// Flower 的 WSL 助手：在发行版内批量列目录、读文件、解析路径。
//
// Windows 侧的 Flower 经 \\wsl.localhost 逐个访问 WSL 文件，每次要 3～23 ms；扫描类操作一次要上千次。
// 助手常驻在发行版里，一次请求做完一批，只提供只读原语，不做权限判断：
// 工作区边界、链接与凭据位置、忽略规则、匹配与编码识别都留在 Windows 侧的现有代码里。
//
// 协议：标准输入每行一个 JSON 请求 { id, op, paths?, limit? }，
// 标准输出每行一个响应 { id, result } 或 { id, error }。请求各自并发处理，响应顺序不固定。
// 标准输入关闭即退出；没有进行中的请求超过 -idle（缺省 5 分钟）也退出，不长期占住 WSL 虚拟机。
package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"
)

// version 由打包时的 -ldflags "-X main.version=<应用版本>" 写入。
var version = "dev"

// 单行请求的上限：批量路径清单最多几百 KB，留足余量。
const lineLimit = 64 << 20

type request struct {
	ID    int64    `json:"id"`
	Op    string   `json:"op"`
	Paths []string `json:"paths"`
	Limit int64    `json:"limit"`
	// read 的可选筛选，只省去传回必然用不上的内容，是否命中仍由调用方判断：
	// Text 时按 Flower 的 decodeText 规则认定的二进制文件不传内容；
	// Contains 非空时，合法 UTF-8 文件里找不到这段文字（Fold 时只忽略 ASCII 大小写）的不传内容。
	Text     bool   `json:"text"`
	Contains string `json:"contains"`
	Fold     bool   `json:"fold"`
}

type response struct {
	ID     int64  `json:"id"`
	Result any    `json:"result,omitempty"`
	Error  string `json:"error,omitempty"`
}

// failure 是批量结果里单个路径的错误：系统错误为 ENOENT 一类的代号，其余为 too-large、not-file 等。
type failure struct {
	Error string `json:"error"`
}

type entry struct {
	Name    string  `json:"name"`
	Type    string  `json:"type"`
	Size    int64   `json:"size"`
	MtimeMs float64 `json:"mtimeMs"`
}

type listing struct {
	Entries []entry `json:"entries"`
	// 名称不是合法 UTF-8 的条目无法经 JSON 原样传回，跳过并计数。
	Skipped int `json:"skipped,omitempty"`
	// 目录自身的设备号与 inode，调用方与 resolve 的结果核对，确认列出的正是解析过的目录。
	Dev string `json:"dev"`
	Ino string `json:"ino"`
}

type content struct {
	Size    int64   `json:"size"`
	MtimeMs float64 `json:"mtimeMs"`
	Data    []byte  `json:"data"`
}

type resolved struct {
	Real string `json:"real"`
	Type string `json:"type"`
	Dev  string `json:"dev"`
	Ino  string `json:"ino"`
}

var errnoNames = map[syscall.Errno]string{
	syscall.ENOENT:  "ENOENT",
	syscall.ENOTDIR: "ENOTDIR",
	syscall.EACCES:  "EACCES",
	syscall.EPERM:   "EPERM",
	syscall.ELOOP:   "ELOOP",
	syscall.EISDIR:  "EISDIR",
}

func code(err error) string {
	var errno syscall.Errno
	if errors.As(err, &errno) {
		if name, ok := errnoNames[errno]; ok {
			return name
		}
	}
	return err.Error()
}

func kind(mode os.FileMode) string {
	switch {
	case mode.IsRegular():
		return "file"
	case mode.IsDir():
		return "directory"
	case mode&os.ModeSymlink != 0:
		return "symlink"
	default:
		return "other"
	}
}

func millis(info os.FileInfo) float64 {
	return float64(info.ModTime().UnixNano()) / 1e6
}

// identity 以十进制文字给出设备号与 inode：数值可能超出 JS 的安全整数范围。
func identity(info os.FileInfo) (string, string) {
	if stat, ok := info.Sys().(*syscall.Stat_t); ok {
		return fmt.Sprint(stat.Dev), fmt.Sprint(stat.Ino)
	}
	return "", ""
}

// list 按目录自身的顺序列出条目，不排序，与 Node 的 opendir 一致；类型按 lstat 判断，不跟随链接。
func list(path string) any {
	dir, err := os.Open(path)
	if err != nil {
		return failure{code(err)}
	}
	defer dir.Close()
	self, err := dir.Stat()
	if err != nil {
		return failure{code(err)}
	}
	items, err := dir.ReadDir(-1)
	if err != nil {
		return failure{code(err)}
	}
	result := listing{Entries: make([]entry, 0, len(items))}
	result.Dev, result.Ino = identity(self)
	for _, item := range items {
		if !utf8.ValidString(item.Name()) {
			result.Skipped++
			continue
		}
		info, err := item.Info()
		if err != nil {
			// 列出后被删除的条目当作不存在。
			continue
		}
		result.Entries = append(result.Entries, entry{item.Name(), kind(info.Mode()), info.Size(), millis(info)})
	}
	return result
}

// binary 与 Flower 的 decodeText 相同：没有 UTF-8 或 UTF-16LE 的 BOM，且前 8000 字节里有 NUL。
func binary(data []byte) bool {
	if bytes.HasPrefix(data, []byte{0xef, 0xbb, 0xbf}) || bytes.HasPrefix(data, []byte{0xff, 0xfe}) {
		return false
	}
	return bytes.IndexByte(data[:min(len(data), 8000)], 0) >= 0
}

func asciiLower(data []byte) []byte {
	lower := make([]byte, len(data))
	for i, b := range data {
		if 'A' <= b && b <= 'Z' {
			b += 'a' - 'A'
		}
		lower[i] = b
	}
	return lower
}

// absent 判断文件里必然没有这段文字：只对合法 UTF-8 下结论（Flower 按 UTF-8 原样解码），
// GBK、UTF-16 等其他编码一律交给调用方解码后判断。
func absent(data []byte, needle string, fold bool) bool {
	if !utf8.Valid(data) {
		return false
	}
	if fold {
		return !bytes.Contains(asciiLower(data), asciiLower([]byte(needle)))
	}
	return !bytes.Contains(data, []byte(needle))
}

// read 只读普通文件：链接、目录、管道一律拒绝，以 O_NOFOLLOW|O_NONBLOCK 打开，避免跟随链接或卡在管道上。
func read(path string, req request) any {
	limit := req.Limit
	before, err := os.Lstat(path)
	if err != nil {
		return failure{code(err)}
	}
	if !before.Mode().IsRegular() {
		return failure{"not-file"}
	}
	if before.Size() > limit {
		return failure{"too-large"}
	}
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return failure{code(err)}
	}
	defer file.Close()
	opened, err := file.Stat()
	if err != nil {
		return failure{code(err)}
	}
	// 打开前后须是同一个普通文件，防止检查与打开之间被换成别的文件。
	if !opened.Mode().IsRegular() || !os.SameFile(before, opened) {
		return failure{"not-file"}
	}
	data, err := io.ReadAll(io.LimitReader(file, limit+1))
	if err != nil {
		return failure{code(err)}
	}
	if int64(len(data)) > limit {
		return failure{"too-large"}
	}
	if req.Text && binary(data) {
		return failure{"binary"}
	}
	if req.Contains != "" && absent(data, req.Contains, req.Fold) {
		return failure{"no-match"}
	}
	return content{int64(len(data)), millis(opened), data}
}

func resolve(path string) any {
	real, err := filepath.EvalSymlinks(path)
	if err != nil {
		return failure{code(err)}
	}
	info, err := os.Lstat(real)
	if err != nil {
		return failure{code(err)}
	}
	dev, ino := identity(info)
	return resolved{real, kind(info.Mode()), dev, ino}
}

func batch(paths []string, each func(string) any) any {
	results := make([]any, len(paths))
	for i, path := range paths {
		if !filepath.IsAbs(path) {
			results[i] = failure{"not-absolute"}
		} else {
			results[i] = each(path)
		}
	}
	return results
}

func handle(req request) response {
	switch req.Op {
	case "hello":
		return response{ID: req.ID, Result: map[string]string{"version": version, "arch": runtime.GOARCH}}
	case "list":
		return response{ID: req.ID, Result: batch(req.Paths, list)}
	case "read":
		if req.Limit < 1 {
			return response{ID: req.ID, Error: "bad-request"}
		}
		return response{ID: req.ID, Result: batch(req.Paths, func(path string) any { return read(path, req) })}
	case "resolve":
		return response{ID: req.ID, Result: batch(req.Paths, resolve)}
	}
	return response{ID: req.ID, Error: "unknown-op"}
}

// serve 处理请求直到输入关闭，或连续 idle 时长没有进行中的请求。
func serve(in io.Reader, out io.Writer, idle time.Duration) {
	var (
		mu      sync.Mutex
		active  int
		written sync.Mutex
		pending sync.WaitGroup
	)
	quit := make(chan struct{})
	var once sync.Once
	timer := time.AfterFunc(idle, func() {
		mu.Lock()
		defer mu.Unlock()
		// 计时器触发与新请求开始可能同时发生，以加锁后的计数为准。
		if active == 0 {
			once.Do(func() { close(quit) })
		}
	})
	defer timer.Stop()
	reply := func(res response) {
		line, err := json.Marshal(res)
		if err != nil {
			line, _ = json.Marshal(response{ID: res.ID, Error: err.Error()})
		}
		written.Lock()
		defer written.Unlock()
		out.Write(append(line, '\n'))
	}
	lines := make(chan []byte)
	go func() {
		defer close(lines)
		scanner := bufio.NewScanner(in)
		scanner.Buffer(make([]byte, 64<<10), lineLimit)
		for scanner.Scan() {
			lines <- append([]byte(nil), scanner.Bytes()...)
		}
	}()
	for {
		select {
		case <-quit:
			return
		case line, ok := <-lines:
			if !ok {
				pending.Wait()
				return
			}
			var req request
			if err := json.Unmarshal(line, &req); err != nil {
				reply(response{Error: "bad-request"})
				continue
			}
			mu.Lock()
			active++
			timer.Stop()
			mu.Unlock()
			pending.Add(1)
			go func() {
				defer pending.Done()
				reply(handle(req))
				mu.Lock()
				defer mu.Unlock()
				if active--; active == 0 {
					timer.Reset(idle)
				}
			}()
		}
	}
}

func main() {
	idle := flag.Duration("idle", 5*time.Minute, "没有进行中的请求时，等待多久后退出")
	flag.Parse()
	serve(os.Stdin, os.Stdout, *idle)
}
