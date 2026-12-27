// flower-computer：在后台触发网页类窗口（浏览器、Electron、CEF）里的控件，只用于 Windows。
//
// 驱动对这类窗口只会按屏幕坐标投递点击：下拉选项在另一个弹出窗口里，点击到不了；控件被滚出可见范围时，
// 点到的是那个位置上别的东西。这里直接请控件执行它自己的默认动作，不经过坐标、鼠标与焦点。
package main

import (
	"errors"
	"strings"
	"time"
)

// Frame 是控件在屏幕上的位置（物理像素）。
type Frame struct {
	X int32 `json:"x"`
	Y int32 `json:"y"`
	W int32 `json:"w"`
	H int32 `json:"h"`
}

// Point 是屏幕上的一点（物理像素）。
type Point struct {
	X int32 `json:"x"`
	Y int32 `json:"y"`
}

// stride 是拖动时两次移动的间隔，约一帧。
const stride = 15 * time.Millisecond

// along 是拖动过了 passed 时鼠标该在的位置，到时间就是终点。
// 按实际经过的时间算，不按步数：系统的短暂停顿常比要求的久，按步数走 5 秒的拖动实测要近 9 秒，会碰上超时。
func along(from, to Point, passed, whole time.Duration) Point {
	if passed >= whole {
		return to
	}
	part := func(a, b int32) int32 { return a + int32(int64(b-a)*int64(passed)/int64(whole)) }
	return Point{part(from.X, to.X), part(from.Y, to.Y)}
}

// Target 是要找的控件，取自刚刚那次读取。
type Target struct {
	Role  string `json:"role"`
	Name  string `json:"name"`
	ID    string `json:"automationId"`
	Frame *Frame `json:"frame"`
}

// Candidate 是窗口里同一种类的一个控件。
type Candidate struct {
	Name  string
	ID    string
	Frame Frame
}

var (
	errGone  = errors.New("页面已经变了，找不到这个控件，没有执行。请重新 read。")
	errTwins = errors.New("页面上有几个一样的控件，分不清是哪一个，没有执行。请让用户自己操作这一步。")
)

// 与驱动的位置取整方式不同时会差一两个像素。
const slack = 2

func near(a, b int32) bool { return a-b <= slack && b-a <= slack }

func same(a, b Frame) bool {
	return near(a.X, b.X) && near(a.Y, b.Y) && near(a.W, b.W) && near(a.H, b.H)
}

// pick 找回刚才读到的那个控件：位置与名字都对得上的唯一一个。
// 只按名字找会在列表里点到别的行，所以位置必须对得上；控件没有名字时驱动用它的值代替，这里不因此当成不符。
func pick(all []Candidate, want Target) (int, error) {
	found := -1
	for i, item := range all {
		if want.Frame == nil || !same(item.Frame, *want.Frame) || item.ID != want.ID {
			continue
		}
		if name := strings.TrimSpace(item.Name); name != "" && name != strings.TrimSpace(want.Name) {
			continue
		}
		if found >= 0 {
			return -1, errTwins
		}
		found = i
	}
	if found < 0 {
		return -1, errGone
	}
	return found, nil
}

// stroke 是一个按键：虚拟键码，以及是不是扩展键（方向键一类，少了标记会被当成小键盘）。
type stroke struct {
	code     uintptr
	extended bool
}

// strokes 是网页里能在后台按的键。组合键不行：浏览器按系统当时的键盘状态判断 Ctrl，投递的消息带不上。
var strokes = map[string]stroke{
	"Enter": {0x0D, false}, "Tab": {0x09, false}, "Escape": {0x1B, false}, "Backspace": {0x08, false},
	"Delete": {0x2E, true}, "ArrowUp": {0x26, true}, "ArrowDown": {0x28, true}, "ArrowLeft": {0x25, true},
	"ArrowRight": {0x27, true}, "PageUp": {0x21, true}, "PageDown": {0x22, true}, "Home": {0x24, true}, "End": {0x23, true},
}

// option 找到下拉框里文字相同的选项。
func option(names []string, text string) (int, error) {
	found := -1
	for i, name := range names {
		if strings.TrimSpace(name) != strings.TrimSpace(text) {
			continue
		}
		if found >= 0 {
			return -1, errors.New("下拉框里有几个一样的选项，分不清是哪一个，没有改。请让用户自己选。")
		}
		found = i
	}
	if found >= 0 {
		return found, nil
	}
	const limit = 30
	list := names
	more := ""
	if len(list) > limit {
		list, more = list[:limit], "…"
	}
	return -1, errors.New("下拉框里没有这个选项，没有改。可选：" + strings.Join(list, "、") + more)
}
