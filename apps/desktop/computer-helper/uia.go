//go:build windows

package main

import (
	"errors"
	"fmt"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

// Windows 界面自动化（UI Automation）的 COM 接口，按虚表序号调用；序号取自 UIAutomationClient.h。
const (
	slotRelease = 2

	automationElementFromHandle  = 6
	automationControlViewWalker  = 14
	automationCreateCacheRequest = 20
	automationPropertyCondition  = 23
	automationSetAutoSetFocus    = 59
	automationSetTransactionWait = 63

	cacheAddProperty = 3
	walkerParent     = 3
	arrayLength      = 3
	arrayElement     = 4

	elementFindAllCached   = 8
	elementCurrentPattern  = 16
	elementControlType     = 21
	elementFocused         = 26
	elementEnabled         = 28
	elementOffscreen       = 38
	elementCachedName      = 55
	elementCachedID        = 61
	elementCachedRectangle = 75

	patternAct = 3 // Invoke、Toggle、Select、Expand、ScrollIntoView 都是各自接口的第一个方法

	expandCollapse = 4
	expandState    = 5
)

const (
	propertyRectangle    = 30001
	propertyControlType  = 30003
	propertyName         = 30005
	propertyAutomationID = 30011

	patternInvoke     = 10000
	patternExpand     = 10005
	patternSelection  = 10010
	patternToggle     = 10015
	patternScrollItem = 10017

	scopeDescendants = 4
	typeComboBox     = 50003
	typeListItem     = 50007
	stateCollapsed   = 0
	stateLeaf        = 3

	timedOut = 0x80131505 // UIA_E_TIMEOUT
)

type guid struct {
	a    uint32
	b, c uint16
	d    [8]byte
}

type variant struct {
	kind  uint16
	_     [3]uint16
	value uint64
	_     uint64
}

type object struct{ table *[128]uintptr }

var (
	ole       = syscall.NewLazyDLL("ole32.dll")
	oleaut    = syscall.NewLazyDLL("oleaut32.dll")
	user      = syscall.NewLazyDLL("user32.dll")
	strLen    = oleaut.NewProc("SysStringLen")
	strFree   = oleaut.NewProc("SysFreeString")
	post      = user.NewProc("PostMessageW")
	scanCode  = user.NewProc("MapVirtualKeyW")
	className = user.NewProc("GetClassNameW")

	windowEnabled = user.NewProc("IsWindowEnabled")
	enableWindow  = user.NewProc("EnableWindow")
	toClient      = user.NewProc("ScreenToClient")

	class    = guid{0xe22ad333, 0xb25f, 0x460c, [8]byte{0x83, 0xd0, 0x05, 0x81, 0x10, 0x73, 0x95, 0xc9}}
	contract = guid{0x34723aff, 0x0c9d, 0x49d0, [8]byte{0x98, 0x96, 0x7a, 0xb5, 0x2d, 0xf8, 0xcd, 0x8a}}

	automation *object
	walker     *object
	cache      *object

	// 系统往这些变量里写结果。放在全局：Go 会挪动栈上的变量，传给系统的地址就失效了。全程只有一个线程用它们。
	outObject *object
	outText   *uint16
	outNumber int32
	outRect   [4]int32
	inVariant variant
)

func (o *object) call(slot int, args ...uintptr) error {
	code, _, _ := syscall.SyscallN(o.table[slot], append([]uintptr{uintptr(unsafe.Pointer(o))}, args...)...)
	if uint32(code) == timedOut {
		return errors.New("目标软件没有及时答复，这一步可能已经生效。请先重新 read 再决定，不要直接重做。")
	}
	if int32(code) < 0 {
		return fmt.Errorf("系统拒绝了这一步（0x%08X），没有执行。", uint32(code))
	}
	return nil
}

func (o *object) release() {
	if o != nil {
		o.call(slotRelease)
	}
}

func (o *object) object(slot int, args ...uintptr) (*object, error) {
	outObject = nil
	err := o.call(slot, append(args, uintptr(unsafe.Pointer(&outObject)))...)
	return outObject, err
}

// number 读一个数值属性。读不到要报错：当成 0 会把「不知道」误当成「可见」「已收起」。
func (o *object) number(slot int) (int32, error) {
	outNumber = 0
	err := o.call(slot, uintptr(unsafe.Pointer(&outNumber)))
	return outNumber, err
}

func (o *object) text(slot int) string {
	outText = nil
	if o.call(slot, uintptr(unsafe.Pointer(&outText))) != nil || outText == nil {
		return ""
	}
	size, _, _ := strLen.Call(uintptr(unsafe.Pointer(outText)))
	value := syscall.UTF16ToString(unsafe.Slice(outText, size))
	strFree.Call(uintptr(unsafe.Pointer(outText)))
	return value
}

func (o *object) frame(slot int) Frame {
	outRect = [4]int32{}
	o.call(slot, uintptr(unsafe.Pointer(&outRect)))
	return Frame{outRect[0], outRect[1], outRect[2] - outRect[0], outRect[3] - outRect[1]}
}

// pattern 取控件支持的一种操作；不支持时为 nil，与读取失败分开。
func (o *object) pattern(id uintptr) (*object, error) {
	return o.object(elementCurrentPattern, id)
}

// act 执行控件支持的一种操作；不支持时返回 false。
func (o *object) act(id uintptr) (bool, error) {
	found, err := o.pattern(id)
	if err != nil || found == nil {
		return false, err
	}
	defer found.release()
	return true, found.call(patternAct)
}

// descendants 列出某种控件，连同名字、标识与位置一次取回，不逐个跨进程问。
func (o *object) descendants(kind int32) ([]*object, []Candidate, error) {
	inVariant = variant{kind: 3, value: uint64(uint32(kind))}
	condition, err := automation.object(automationPropertyCondition, propertyControlType, uintptr(unsafe.Pointer(&inVariant)))
	if err != nil {
		return nil, nil, err
	}
	defer condition.release()
	array, err := o.object(elementFindAllCached, scopeDescendants, uintptr(unsafe.Pointer(condition)), uintptr(unsafe.Pointer(cache)))
	if err != nil || array == nil {
		return nil, nil, err
	}
	defer array.release()
	size, err := array.number(arrayLength)
	if err != nil {
		return nil, nil, err
	}
	var items []*object
	var facts []Candidate
	for i := range size {
		item, err := array.object(arrayElement, uintptr(i))
		if err != nil || item == nil {
			continue
		}
		items = append(items, item)
		facts = append(facts, Candidate{item.text(elementCachedName), item.text(elementCachedID), item.frame(elementCachedRectangle)})
	}
	return items, facts, nil
}

func address(o *object) uintptr { return uintptr(unsafe.Pointer(o)) }

func releaseAll(items []*object) {
	for _, item := range items {
		item.release()
	}
}

// chromium 判断窗口是不是浏览器内核自己的顶层窗口：只有它会把投递来的按键交给网页。
func chromium(window uintptr) bool {
	var name [64]uint16
	size, _, _ := className.Call(window, uintptr(unsafe.Pointer(&name[0])), uintptr(len(name)))
	return strings.HasPrefix(syscall.UTF16ToString(name[:size]), "Chrome_WidgetWin_")
}

// usable 判断窗口现在收不收鼠标和键盘。
func usable(window uintptr) bool {
	enabled, _, _ := windowEnabled.Call(window)
	return enabled != 0
}

// 鼠标消息与其中表示按键按着的标志。
const (
	mouseMove  = 0x0200
	leftDown   = 0x0201
	leftUp     = 0x0202
	leftDouble = 0x0203
	rightDown  = 0x0204
	rightUp    = 0x0205
	leftHeld   = 0x0001
	rightHeld  = 0x0002
)

// mouse 给窗口投递一条鼠标消息，位置换成窗口内的坐标。
func mouse(window, message, buttons uintptr, at Point) error {
	if ok, _, _ := toClient.Call(window, uintptr(unsafe.Pointer(&at))); ok == 0 {
		return errors.New("这个窗口已经关闭，没有执行。")
	}
	where := uintptr(uint32(uint16(at.Y))<<16 | uint32(uint16(at.X)))
	if ok, _, _ := post.Call(window, message, buttons, where); ok == 0 {
		return errors.New("这个窗口不接受后台操作，没有执行。请让用户自己操作这一步。")
	}
	return nil
}

// strike 把一次按下与松开投递给窗口，不经过系统的键盘输入，用户正在打的字不受影响。
func strike(window uintptr, key stroke) error {
	scan, _, _ := scanCode.Call(key.code, 0)
	detail := uintptr(1) | scan<<16
	if key.extended {
		detail |= 1 << 24
	}
	const keyDown, keyUp = 0x100, 0x101
	if sent, _, _ := post.Call(window, keyDown, key.code, detail); sent == 0 {
		return errors.New("按键没有送出去，没有执行。")
	}
	time.Sleep(30 * time.Millisecond)
	post.Call(window, keyUp, key.code, detail|3<<30)
	return nil
}

// connect 接上系统的界面自动化服务。
func connect() error {
	ole.NewProc("CoInitializeEx").Call(0, 0)
	code, _, _ := ole.NewProc("CoCreateInstance").Call(uintptr(unsafe.Pointer(&class)), 0, 1, uintptr(unsafe.Pointer(&contract)), uintptr(unsafe.Pointer(&outObject)))
	if int32(code) < 0 {
		return fmt.Errorf("系统的界面自动化服务不可用（0x%08X）。", uint32(code))
	}
	automation = outObject
	// 默认会在每次操作前把目标切到前台，用户正在打的字就会跑进去；必须关掉，关不掉就不提供。
	if err := automation.call(automationSetAutoSetFocus, 0); err != nil {
		return err
	}
	if err := automation.call(automationSetTransactionWait, 5000); err != nil {
		return err
	}
	var err error
	if walker, err = automation.object(automationControlViewWalker); err != nil {
		return err
	}
	if cache, err = automation.object(automationCreateCacheRequest); err != nil {
		return err
	}
	for _, id := range []uintptr{propertyName, propertyAutomationID, propertyRectangle} {
		if err := cache.call(cacheAddProperty, id); err != nil {
			return err
		}
	}
	return nil
}
