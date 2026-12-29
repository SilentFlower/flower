//go:build windows

package main

import (
	"errors"
	"runtime"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

// 窗口的显示方式、层级与样式，取自 WinUser.h。
const (
	showNoActivate    = 4 // 还原但不激活
	showMinNoActive   = 7 // 最小化且不激活别的窗口
	showHere          = 8 // 按现在的大小位置显示，不激活
	bottom            = 1
	topmost           = ^uintptr(0)
	keepPlaceInactive = 0x4013 // 不改大小、不改位置、不激活，不等对方处理完
	toMaximized       = 2      // 还原后回到最大化
	asyncPlacement    = 4
	visibleStyle      = 0x10000000
	topmostStyle      = 0x8

	patternValue = 10002
	valueSet     = 3
)

var (
	kernel = syscall.NewLazyDLL("kernel32.dll")

	iconic       = user.NewProc("IsIconic")
	front        = user.NewProc("GetForegroundWindow")
	showWindow   = user.NewProc("ShowWindow")
	showAsync    = user.NewProc("ShowWindowAsync")
	setPos       = user.NewProc("SetWindowPos")
	findChild    = user.NewProc("FindWindowExW")
	windowStyle  = user.NewProc("GetWindowLongW")
	getPlacement = user.NewProc("GetWindowPlacement")
	setPlacement = user.NewProc("SetWindowPlacement")
	textAlloc    = oleaut.NewProc("SysAllocString")
	setFront     = user.NewProc("SetForegroundWindow")
	setActive    = user.NewProc("SetActiveWindow")
	hung         = user.NewProc("IsHungAppWindow")
	neighbour    = user.NewProc("GetWindow")
	threadOf     = user.NewProc("GetWindowThreadProcessId")
	attach       = user.NewProc("AttachThreadInput")
	peekMessage  = user.NewProc("PeekMessageW")
)

func is(proc *syscall.LazyProc, window uintptr) bool {
	yes, _, _ := proc.Call(window)
	return yes != 0
}

func named(window uintptr) string {
	var name [64]uint16
	size, _, _ := className.Call(window, uintptr(unsafe.Pointer(&name[0])), uintptr(len(name)))
	return syscall.UTF16ToString(name[:size])
}

// placement 是窗口还原后的位置与状态（WINDOWPLACEMENT）。
type placement struct {
	size, flags, show uint32
	_                 [4]int32
	_                 [4]int32
}

// opened 是我们从最小化还原的窗口与它原来的样子，本程序退出时照着收回去，见 tuck。
var opened = map[uintptr]origin{}

// origin 是还原前的样子：再还原时要不要最大化；是不是总在最前（沉到底会丢掉这一项）。
type origin struct{ maximized, topmost bool }

// taken 是到过前台的窗口：用户点开、接手了，之后怎么放由用户决定，不再收回。
var taken sync.Map

// wake 让窗口在后台也能读和操作，不激活它、不挪到用户的窗口前面：
// 最小化的还原到所有窗口后面；浏览器内核的窗口被完全挡住时会停下画面，读到的是旧内容，让它恢复。
// 答复 Restored 为这次还原了窗口；Asleep 为画面仍然停着，读到的可能是旧内容。
func wake(window uintptr) Reply {
	var reply Reply
	if is(iconic, window) {
		at := placement{size: uint32(unsafe.Sizeof(placement{}))}
		getPlacement.Call(window, uintptr(unsafe.Pointer(&at)))
		// 发出请求前就记下：软件响应慢时可能过一会儿才还原，那时也要收回。
		background()
		before, known := opened[window]
		if _, used := taken.Load(window); !known || used {
			before.maximized = at.flags&toMaximized != 0
		}
		style, _, _ := windowStyle.Call(window, ^uintptr(19))
		before.topmost = before.topmost || style&topmostStyle != 0
		opened[window] = before
		// 只看这次还原之后用户有没有点开过。
		taken.Delete(window)
		// 先沉到底再还原，不会在用户的窗口前面闪一下。都不等对方处理完：软件没有响应时不能把自己卡住。
		setPos.Call(window, bottom, 0, 0, 0, 0, keepPlaceInactive)
		showAsync.Call(window, showNoActivate)
		setPos.Call(window, bottom, 0, 0, 0, 0, keepPlaceInactive)
		for range 40 {
			if !is(iconic, window) {
				reply.Restored = true
				break
			}
			time.Sleep(25 * time.Millisecond)
		}
		if !reply.Restored {
			return reply
		}
	}
	if !chromium(window) {
		return reply
	}
	if reply.Restored {
		// 刚还原时会先显示一下，浏览器随后才算出它被挡住：等它算完再处理。
		time.Sleep(250 * time.Millisecond)
	} else if !asleep(window) {
		return reply
	}
	preview(true)
	for range 30 {
		if !asleep(window) {
			// 画面恢复后，停着期间的变化要过几帧才反映到界面结构里。
			time.Sleep(settle)
			return reply
		}
		time.Sleep(20 * time.Millisecond)
	}
	reply.Asleep = true
	return reply
}

// asleep 判断浏览器内核的窗口是不是停下了画面：这时网页所在的子窗口会被它藏起来或移走，一个显示着的都找不到。
func asleep(window uintptr) bool {
	name, _ := syscall.UTF16PtrFromString("Chrome_RenderWidgetHostHWND")
	for child := uintptr(0); ; {
		child, _, _ = findChild.Call(window, child, uintptr(unsafe.Pointer(name)), 0)
		if child == 0 {
			return true
		}
		// 每个标签页各有一个，只有当前那个会显示。不看整个窗口的可见性，只看它自己。
		if style, _, _ := windowStyle.Call(child, ^uintptr(15)); style&visibleStyle != 0 {
			return false
		}
	}
}

var previews chan bool
var previewed = make(chan struct{})

// background 起一个收窗口消息的线程，第一次用到时起。
func background() {
	if previews == nil {
		previews = make(chan bool)
		go listen()
	}
}

// preview 告诉浏览器内核「任务栏缩略图正显示着」，它就会把被挡住的窗口也当作看得见、照常更新画面。
// 它靠窗口类名认缩略图（Chromium 的 native_window_occlusion_tracker_win.cc），所以这里放一个同名的窗口：
// 一个像素、在屏幕外、不激活、不进任务栏。真的缩略图收起后它会恢复原来的判断，所以每次都重新显示一遍。
func preview(on bool) {
	background()
	previews <- on
	<-previewed
}

// listen 单独占一个线程：缩略图窗口要有人收消息，否则别的软件广播消息时会等它；前台切换的通知也从这里收。
func listen() {
	runtime.LockOSThread()
	name, _ := syscall.UTF16PtrFromString("TaskListThumbnailWnd")
	module, _, _ := kernel.NewProc("GetModuleHandleW").Call(0)
	kind := struct {
		size, style               uint32
		proc                      uintptr
		_                         [2]int32
		module, icon, cursor, ink uintptr
		menu, name                *uint16
		small                     uintptr
	}{proc: user.NewProc("DefWindowProcW").Addr(), module: module, name: name}
	kind.size = uint32(unsafe.Sizeof(kind))
	user.NewProc("RegisterClassExW").Call(uintptr(unsafe.Pointer(&kind)))
	const popup, quiet = 0x80000000, 0x08000080 // 无边框；不激活、不进任务栏
	outside := ^uintptr(31999)
	window, _, _ := user.NewProc("CreateWindowExW").Call(quiet, uintptr(unsafe.Pointer(name)), 0, popup, outside, outside, 1, 1, 0, 0, module, 0)
	const foreground = 3
	noticed := syscall.NewCallback(func(_, _, at, _, _, _, _ uintptr) uintptr {
		// 驱动第一次点网页类窗口时系统也会发一次通知，实际没有切过去：以现在真的在前台为准。
		if now, _, _ := front.Call(); now == at {
			taken.Store(at, true)
		}
		return 0
	})
	user.NewProc("SetWinEventHook").Call(foreground, foreground, 0, noticed, 0, 0, 0)
	dispatch := user.NewProc("DispatchMessageW")
	var message [48]byte
	for {
		select {
		case on := <-previews:
			showWindow.Call(window, 0)
			if on {
				showWindow.Call(window, showHere)
			}
			previewed <- struct{}{}
		case <-time.After(30 * time.Millisecond):
			for {
				if some, _, _ := peekMessage.Call(uintptr(unsafe.Pointer(&message)), 0, 0, 0, 1); some == 0 {
					break
				}
				dispatch.Call(uintptr(unsafe.Pointer(&message)))
			}
		}
	}
}

// joined 暂时和窗口所在的线程共用输入状态，在这期间做 act；接不上时不做。
func joined(window uintptr, act func()) {
	// 没有响应的软件会让我们一起卡住。
	if is(hung, window) {
		return
	}
	// 接之前双方都要有消息队列，查看一次消息就会有。
	var message [48]byte
	peekMessage.Call(uintptr(unsafe.Pointer(&message)), 0, 0, 0, 0)
	mine, _, _ := kernel.NewProc("GetCurrentThreadId").Call()
	theirs, _, _ := threadOf.Call(window, 0)
	if done, _, _ := attach.Call(mine, theirs, 1); done == 0 {
		return
	}
	defer attach.Call(mine, theirs, 0)
	act()
}

// shared 判断用户是不是正在用同一个浏览器的另一个窗口。两个窗口在同一个线程：激活一个就切过去，一个弹出菜单两个都打不了字。
func shared(window uintptr) bool {
	now, _, _ := front.Call()
	if now == 0 || now == window {
		return false
	}
	theirs, _, _ := threadOf.Call(now, 0)
	owner, _, _ := threadOf.Call(window, 0)
	return theirs == owner
}

// dismiss 收起点右键弹出的浏览器自带菜单，答复有没有收起。它开着时会收走这个浏览器所有窗口的按键。
// 只在 shared 时用：平时菜单不碍事，里面的项读得到、点得着。网页自己画的菜单不是单独的窗口，不受影响。
func dismiss(window uintptr) bool {
	const ownedBy, closeWindow, menuStyle = 4, 0x10, 0x08000008 // 不激活、总在最前
	name, _ := syscall.UTF16PtrFromString("Chrome_WidgetWin_1")
	found := false
	for began := time.Now(); time.Since(began) < 2*settle; time.Sleep(5 * time.Millisecond) {
		for at := uintptr(0); ; {
			if at, _, _ = findChild.Call(0, at, uintptr(unsafe.Pointer(name)), 0); at == 0 {
				break
			}
			owner, _, _ := neighbour.Call(at, ownedBy)
			style, _, _ := windowStyle.Call(at, ^uintptr(15))
			extra, _, _ := windowStyle.Call(at, ^uintptr(19))
			if owner == window && style&visibleStyle != 0 && extra&menuStyle == menuStyle {
				post.Call(at, closeWindow, 0, 0)
				found = true
			}
		}
	}
	return found
}

// calmly 按下鼠标，尽量不让窗口跳到用户面前。浏览器内核收到按下时，发现自己没有激活就会激活自己，禁用窗口也挡不住。
// 所以先在它自己的线程里把它设成激活的：那只是它自己的记录，屏幕上的前台窗口与层级通常不变。
// 两种情况仍会跳出来，一发现就切回去：它刚被打开、还留着系统给的一次切到前台的机会；用户正在用同一个浏览器的
// 另一个窗口，两个窗口在同一个线程，一设就切过去，所以这时不设。
func calmly(window uintptr, act func() error) error {
	before, _, _ := front.Call()
	if before == window {
		return act()
	}
	above, _, _ := neighbour.Call(window, 3)
	_, used := taken.Load(window)
	jumped := false
	giveBack := func() {
		if now, _, _ := front.Call(); now != window || before == 0 {
			return
		}
		jumped = true
		joined(window, func() { setFront.Call(before) })
		if above != 0 {
			setPos.Call(window, above, 0, 0, 0, 0, keepPlaceInactive)
		}
	}
	if !shared(window) {
		joined(window, func() { setActive.Call(window) })
		giveBack()
	}
	err := act()
	// 每隔几毫秒看一次，用户正在打的字才不会跑进这个窗口。
	for began := time.Now(); time.Since(began) < hold; time.Sleep(3 * time.Millisecond) {
		giveBack()
	}
	if jumped && !used {
		// 这次到前台不是用户点开的：等通知到了再划掉，用完照样收回。
		time.Sleep(settle)
		taken.Delete(window)
	}
	return err
}

// tuck 收尾：撤掉缩略图窗口，把还原过的窗口收回最小化。用户这期间点开过的不收。
func tuck() {
	if previews == nil {
		return
	}
	preview(false)
	for window, before := range opened {
		at, _, _ := front.Call()
		// 现在还最小化着的也要收：软件没响应时，还原的请求可能还排着队，收回的请求排在它后面才不会漏。
		if _, used := taken.Load(window); !used && at != window {
			shrink(window, before.maximized)
		}
		if before.topmost {
			setPos.Call(window, topmost, 0, 0, 0, 0, keepPlaceInactive)
		}
	}
}

// shrink 收回最小化，记得它原来是不是最大化。
func shrink(window uintptr, maximized bool) {
	at := placement{size: uint32(unsafe.Sizeof(placement{}))}
	if ok, _, _ := getPlacement.Call(window, uintptr(unsafe.Pointer(&at))); ok == 0 {
		return
	}
	at.show, at.flags = showMinNoActive, asyncPlacement
	if maximized {
		at.flags |= toMaximized
	}
	setPlacement.Call(window, uintptr(unsafe.Pointer(&at)))
}

var errAsleep = errors.New("这个窗口被别的窗口完全挡住了，画面停着，没有执行。请让用户把它露出来一部分，再重新 read。")

// fill 直接写输入框的值，用于被完全挡住的窗口：驱动这时一律拒绝填写。
func fill(request Request) (Reply, error) {
	if asleep(request.Window) {
		return Reply{}, errAsleep
	}
	if !usable(request.Window) {
		return Reply{}, errDialog
	}
	item, err := find(request)
	if err != nil {
		return Reply{}, err
	}
	defer item.release()
	value, err := item.pattern(patternValue)
	if err != nil {
		return Reply{}, err
	}
	if value == nil {
		return Reply{}, errors.New("这个控件不接受直接填写，没有执行。请让用户自己填。")
	}
	defer value.release()
	text, err := syscall.UTF16PtrFromString(request.Text)
	if err != nil {
		return Reply{}, errors.New("文字里有不能输入的字符，没有执行。")
	}
	written, _, _ := textAlloc.Call(uintptr(unsafe.Pointer(text)))
	defer strFree.Call(written)
	// 找控件要一会儿，这期间用户可能已经按了停止：之后写进去的就是用户没想到的内容。
	select {
	case <-gone:
		return Reply{}, errors.New("操作已停止。")
	default:
	}
	err = value.call(valueSet, written)
	return Reply{Done: err == nil}, err
}
