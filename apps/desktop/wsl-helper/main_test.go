package main

import (
	"bufio"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"
)

// session 在内存管道上运行助手，按编号收集响应。
type session struct {
	in      *io.PipeWriter
	out     *bufio.Scanner
	stopped chan struct{}
}

func start(t *testing.T, idle time.Duration) *session {
	t.Helper()
	inReader, inWriter := io.Pipe()
	outReader, outWriter := io.Pipe()
	s := &session{in: inWriter, out: bufio.NewScanner(outReader), stopped: make(chan struct{})}
	s.out.Buffer(make([]byte, 1<<20), lineLimit)
	go func() {
		serve(inReader, outWriter, idle)
		outWriter.Close()
		close(s.stopped)
	}()
	t.Cleanup(func() { inWriter.Close() })
	return s
}

func (s *session) send(t *testing.T, line string) {
	t.Helper()
	if _, err := io.WriteString(s.in, line+"\n"); err != nil {
		t.Fatal(err)
	}
}

type reply struct {
	ID     int64           `json:"id"`
	Result json.RawMessage `json:"result"`
	Error  string          `json:"error"`
}

func (s *session) next(t *testing.T) reply {
	t.Helper()
	if !s.out.Scan() {
		t.Fatal("助手没有返回响应")
	}
	var r reply
	if err := json.Unmarshal(s.out.Bytes(), &r); err != nil {
		t.Fatal(err)
	}
	return r
}

func (s *session) call(t *testing.T, req map[string]any) reply {
	t.Helper()
	line, _ := json.Marshal(req)
	s.send(t, string(line))
	return s.next(t)
}

type item struct {
	Name    string  `json:"name"`
	Type    string  `json:"type"`
	Size    int64   `json:"size"`
	MtimeMs float64 `json:"mtimeMs"`
	Entries []item  `json:"entries"`
	Skipped int     `json:"skipped"`
	Error   string  `json:"error"`
	Data    string  `json:"data"`
	Real    string  `json:"real"`
	Dev     string  `json:"dev"`
	Ino     string  `json:"ino"`
}

func results(t *testing.T, r reply) []item {
	t.Helper()
	if r.Error != "" {
		t.Fatalf("请求失败：%s", r.Error)
	}
	var list []item
	if err := json.Unmarshal(r.Result, &list); err != nil {
		t.Fatal(err)
	}
	return list
}

// fixture 建一个含普通文件、子目录、链接、管道与非 UTF-8 名称的目录。
func fixture(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	must := func(err error) {
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.WriteFile(filepath.Join(root, "a.txt"), []byte("你好"), 0o644))
	must(os.Mkdir(filepath.Join(root, "sub"), 0o755))
	must(os.WriteFile(filepath.Join(root, "sub", "b.txt"), []byte("b"), 0o644))
	must(os.Symlink(filepath.Join(root, "sub"), filepath.Join(root, "link")))
	must(os.Symlink(filepath.Join(root, "a.txt"), filepath.Join(root, "file-link")))
	must(syscall.Mkfifo(filepath.Join(root, "pipe"), 0o644))
	must(os.WriteFile(filepath.Join(root, "bad\xff.txt"), []byte("x"), 0o644))
	return root
}

func TestHello(t *testing.T) {
	s := start(t, time.Minute)
	r := s.call(t, map[string]any{"id": 1, "op": "hello"})
	var hello map[string]string
	json.Unmarshal(r.Result, &hello)
	if r.ID != 1 || hello["version"] != version || hello["arch"] != runtime.GOARCH {
		t.Fatalf("hello 结果不对：%+v %v", r, hello)
	}
}

func TestList(t *testing.T) {
	root := fixture(t)
	s := start(t, time.Minute)
	list := results(t, s.call(t, map[string]any{
		"id": 2, "op": "list", "paths": []string{root, filepath.Join(root, "missing"), filepath.Join(root, "a.txt"), "relative"},
	}))
	types := map[string]string{}
	for _, e := range list[0].Entries {
		types[e.Name] = e.Type
		if e.Name == "a.txt" && (e.Size != int64(len("你好")) || e.MtimeMs <= 0) {
			t.Fatalf("a.txt 的大小或修改时间不对：%+v", e)
		}
	}
	want := map[string]string{"a.txt": "file", "sub": "directory", "link": "symlink", "file-link": "symlink", "pipe": "other"}
	if fmt.Sprint(types) != fmt.Sprint(want) || list[0].Skipped != 1 {
		t.Fatalf("条目类型不对：%v，跳过 %d", types, list[0].Skipped)
	}
	if list[1].Error != "ENOENT" || list[2].Error != "ENOTDIR" || list[3].Error != "not-absolute" {
		t.Fatalf("错误代号不对：%+v", list[1:])
	}
}

func TestRead(t *testing.T) {
	root := fixture(t)
	big := filepath.Join(root, "big.bin")
	if err := os.WriteFile(big, make([]byte, 11), 0o644); err != nil {
		t.Fatal(err)
	}
	s := start(t, time.Minute)
	done := make(chan []item)
	go func() {
		done <- results(t, s.call(t, map[string]any{
			"id": 3, "op": "read", "limit": 10,
			"paths": []string{
				filepath.Join(root, "a.txt"), filepath.Join(root, "file-link"), filepath.Join(root, "pipe"),
				filepath.Join(root, "sub"), big, filepath.Join(root, "missing"),
			},
		}))
	}()
	var list []item
	select {
	case list = <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("读取管道时卡住")
	}
	data, _ := base64.StdEncoding.DecodeString(list[0].Data)
	if string(data) != "你好" || list[0].Size != int64(len(data)) || list[0].MtimeMs <= 0 {
		t.Fatalf("普通文件读取不对：%+v", list[0])
	}
	got := []string{list[1].Error, list[2].Error, list[3].Error, list[4].Error, list[5].Error}
	if strings.Join(got, ",") != "not-file,not-file,not-file,too-large,ENOENT" {
		t.Fatalf("拒绝原因不对：%v", got)
	}
	if r := s.call(t, map[string]any{"id": 4, "op": "read", "paths": []string{big}}); r.Error != "bad-request" {
		t.Fatalf("缺少上限时应拒绝：%+v", r)
	}
}

func TestReadFilters(t *testing.T) {
	root := t.TempDir()
	files := map[string][]byte{
		"plain.txt":   []byte("Hello 待办\n"),
		"other.txt":   []byte("nothing here\n"),
		"binary.bin":  {'a', 0, 'b'},
		"bom8.txt":    append([]byte{0xef, 0xbb, 0xbf, 0}, []byte("Hello")...),
		"utf16.txt":   {0xff, 0xfe, 'H', 0, 'i', 0},
		"gbk.txt":     {0xb4, 0xfd, 0xb0, 0xec},
		"late-nul.md": append(make([]byte, 8000), 0),
	}
	for i := range files["late-nul.md"][:8000] {
		files["late-nul.md"][i] = 'x'
	}
	paths := []string{}
	for _, name := range []string{"plain.txt", "other.txt", "binary.bin", "bom8.txt", "utf16.txt", "gbk.txt", "late-nul.md"} {
		path := filepath.Join(root, name)
		if err := os.WriteFile(path, files[name], 0o644); err != nil {
			t.Fatal(err)
		}
		paths = append(paths, path)
	}
	s := start(t, time.Minute)
	outcome := func(list []item) string {
		parts := []string{}
		for _, entry := range list {
			if entry.Error != "" {
				parts = append(parts, entry.Error)
			} else {
				parts = append(parts, "data")
			}
		}
		return strings.Join(parts, ",")
	}
	// 二进制按 decodeText 的规则：带 BOM 的不算，NUL 在前 8000 字节之后的不算。
	text := results(t, s.call(t, map[string]any{"id": 9, "op": "read", "limit": 1 << 20, "text": true, "paths": paths}))
	if got := outcome(text); got != "data,data,binary,data,data,data,data" {
		t.Fatalf("二进制筛选不对：%s", got)
	}
	// 文字筛选只对合法 UTF-8 下结论；UTF-16、GBK 照常传回。忽略大小写只折叠 ASCII。
	folded := results(t, s.call(t, map[string]any{"id": 10, "op": "read", "limit": 1 << 20, "contains": "hello 待办", "fold": true, "paths": paths}))
	if got := outcome(folded); got != "data,no-match,no-match,no-match,data,data,no-match" {
		t.Fatalf("忽略大小写的文字筛选不对：%s", got)
	}
	exact := results(t, s.call(t, map[string]any{"id": 11, "op": "read", "limit": 1 << 20, "contains": "hello", "paths": paths}))
	if got := outcome(exact); got != "no-match,no-match,no-match,no-match,data,data,no-match" {
		t.Fatalf("区分大小写的文字筛选不对：%s", got)
	}
}

func TestResolve(t *testing.T) {
	root := fixture(t)
	real, _ := filepath.EvalSymlinks(root)
	s := start(t, time.Minute)
	list := results(t, s.call(t, map[string]any{
		"id": 5, "op": "resolve", "paths": []string{filepath.Join(root, "link"), filepath.Join(root, "a.txt"), filepath.Join(root, "missing")},
	}))
	if list[0].Real != filepath.Join(real, "sub") || list[0].Type != "directory" {
		t.Fatalf("目录链接解析不对：%+v", list[0])
	}
	if list[1].Real != filepath.Join(real, "a.txt") || list[1].Type != "file" || list[2].Error != "ENOENT" {
		t.Fatalf("解析结果不对：%+v", list[1:])
	}
	// 解析与列目录给出的设备号、inode 相同，调用方据此确认列出的正是解析过的目录。
	listed := results(t, s.call(t, map[string]any{"id": 8, "op": "list", "paths": []string{filepath.Join(root, "sub")}}))
	if list[0].Ino == "" || listed[0].Dev != list[0].Dev || listed[0].Ino != list[0].Ino {
		t.Fatalf("目录身份不一致：解析 %s/%s，列出 %s/%s", list[0].Dev, list[0].Ino, listed[0].Dev, listed[0].Ino)
	}
}

func TestBadRequests(t *testing.T) {
	s := start(t, time.Minute)
	s.send(t, "{坏的 JSON")
	if r := s.next(t); r.ID != 0 || r.Error != "bad-request" {
		t.Fatalf("坏请求应返回 bad-request：%+v", r)
	}
	if r := s.call(t, map[string]any{"id": 6, "op": "delete"}); r.ID != 6 || r.Error != "unknown-op" {
		t.Fatalf("未知操作应返回 unknown-op：%+v", r)
	}
}

func TestConcurrentRequests(t *testing.T) {
	root := fixture(t)
	s := start(t, time.Minute)
	const count = 50
	go func() {
		for id := 1; id <= count; id++ {
			line, _ := json.Marshal(map[string]any{"id": id, "op": "list", "paths": []string{root}})
			s.send(t, string(line))
		}
	}()
	seen := map[int64]bool{}
	for range count {
		r := s.next(t)
		if len(results(t, r)[0].Entries) != 5 {
			t.Fatalf("并发请求 %d 的结果不完整", r.ID)
		}
		seen[r.ID] = true
	}
	if len(seen) != count {
		t.Fatalf("响应编号有重复或缺失：%d", len(seen))
	}
}

func TestIdleExit(t *testing.T) {
	s := start(t, 100*time.Millisecond)
	s.call(t, map[string]any{"id": 7, "op": "hello"})
	select {
	case <-s.stopped:
	case <-time.After(5 * time.Second):
		t.Fatal("空闲后没有退出")
	}
}

func TestInputClosed(t *testing.T) {
	s := start(t, time.Minute)
	s.in.Close()
	select {
	case <-s.stopped:
	case <-time.After(5 * time.Second):
		t.Fatal("输入关闭后没有退出")
	}
}
