//go:build windows

package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"runtime"
	"sync"
	"time"
)

// Request 是一行请求：press 触发控件的默认动作；choose 在下拉框里选中文字为 Text 的选项；key 在输入框里按 Key。
// 浏览器不在前台时不理会「展开下拉框」的请求，只认落在上面的点击，所以下拉框要由调用方点开；
// 点开之后的选项则相反，点不到、只能在这里选。按键同样要先点一下输入框，网页才认为自己有焦点。Clicked 表示已经点过了。
// guard 记下驱动接下来可能锁住的窗口，见 guarded；Window 为 0 表示用完了。
// gesture 在画面的某个位置单击、双击、右键、长按或拖动，用于没有控件的画布，见 gesture。
// wake 让最小化或被完全挡住的窗口能在后台读和操作，见 wake；fill 填写被完全挡住的窗口里的输入框。
type Request struct {
	Method string  `json:"method"`
	Window uintptr `json:"window"`
	Target
	Text    string `json:"text"`
	Key     string `json:"key"`
	Clicked bool   `json:"clicked"`
	Kind    string `json:"kind"`
	From    Point  `json:"from"`
	To      Point  `json:"to"`
	// Duration 是长按或拖动的毫秒数。
	Duration int `json:"duration"`
}

// Reply 是一行答复。Done：已经执行；Opened：点开了但下拉框里读不到选项（网页自制的下拉框，选项在别处）；
// 都没有时要调用方按画面位置点（下拉框、输入框等），控件已经露出来。Restored 与 Asleep 只用于 wake。
// Menu 只用于右键：弹出了浏览器自带的菜单、已经收起，见 dismiss。
type Reply struct {
	Done     bool   `json:"done,omitempty"`
	Opened   bool   `json:"opened,omitempty"`
	Restored bool   `json:"restored,omitempty"`
	Asleep   bool   `json:"asleep,omitempty"`
	Menu     bool   `json:"menu,omitempty"`
	Error    string `json:"error,omitempty"`
}

var kinds = map[string]int32{
	"Button": 50000, "Calendar": 50001, "CheckBox": 50002, "ComboBox": typeComboBox, "Edit": 50004, "Hyperlink": 50005,
	"Image": 50006, "ListItem": typeListItem, "List": 50008, "Menu": 50009, "MenuBar": 50010, "MenuItem": 50011,
	"ProgressBar": 50012, "RadioButton": 50013, "ScrollBar": 50014, "Slider": 50015, "Spinner": 50016, "StatusBar": 50017,
	"Tab": 50018, "TabItem": 50019, "Text": 50020, "ToolBar": 50021, "ToolTip": 50022, "Tree": 50023, "TreeItem": 50024,
	"Custom": 50025, "Group": 50026, "Thumb": 50027, "DataGrid": 50028, "DataItem": 50029, "Document": 50030,
	"SplitButton": 50031, "Window": 50032, "Pane": 50033, "Header": 50034, "HeaderItem": 50035, "Table": 50036,
	"TitleBar": 50037, "Separator": 50038,
}

// settle 等网页把滚动、展开、收起反映到界面结构里：这些动作是网页异步做的。
const settle = 150 * time.Millisecond

func find(request Request) (*object, error) {
	kind, known := kinds[request.Role]
	if !known {
		return nil, errGone
	}
	root, err := automation.object(automationElementFromHandle, request.Window)
	if err != nil {
		return nil, err
	}
	defer root.release()
	items, facts, err := root.descendants(kind)
	if err != nil {
		return nil, err
	}
	index, err := pick(facts, request.Target)
	for i, item := range items {
		if i != index {
			item.release()
		}
	}
	if err != nil {
		return nil, err
	}
	return items[index], nil
}

// reveal 把滚出可见范围的控件滚回来。下拉框不可见时网页不会展开它。
func reveal(item *object) error {
	hidden, err := item.number(elementOffscreen)
	if err != nil || hidden == 0 {
		return err
	}
	if _, err := item.act(patternScrollItem); err != nil {
		return err
	}
	time.Sleep(settle)
	return nil
}

func isOpen(expander *object) (bool, error) {
	state, err := expander.number(expandState)
	return err == nil && state != stateCollapsed && state != stateLeaf, err
}

func expanded(item *object) (bool, error) {
	expander, err := item.pattern(patternExpand)
	if err != nil || expander == nil {
		return false, err
	}
	defer expander.release()
	return isOpen(expander)
}

// fold 收起展开着的控件，本来就收着或不能展开时什么也不做。
func fold(item *object) error {
	expander, err := item.pattern(patternExpand)
	if err != nil || expander == nil {
		return err
	}
	defer expander.release()
	if open, err := isOpen(expander); err != nil || !open {
		return err
	}
	return expander.call(expandCollapse)
}

// list 找出选项所在的下拉框，不是下拉框里的选项时为 nil。
func list(item *object) *object {
	if kind, _ := item.number(elementControlType); kind != typeListItem {
		return nil
	}
	at := item
	for range 3 {
		above, err := walker.object(walkerParent, address(at))
		if at != item {
			at.release()
		}
		if err != nil || above == nil {
			return nil
		}
		if kind, _ := above.number(elementControlType); kind == typeComboBox {
			return above
		}
		at = above
	}
	at.release()
	return nil
}

func press(request Request) (Reply, error) {
	item, err := find(request)
	if err != nil {
		return Reply{}, err
	}
	defer item.release()
	if err := reveal(item); err != nil {
		return Reply{}, err
	}
	// 选中之后弹出的列表不会自己收起，留着会盖在用户的窗口上。
	box := list(item)
	defer box.release()
	for _, id := range []uintptr{patternInvoke, patternToggle, patternSelection} {
		done, err := item.act(id)
		if err != nil {
			return Reply{}, err
		}
		if !done {
			continue
		}
		if box != nil {
			time.Sleep(settle)
			// 网页可能已经跳走、下拉框也没了。收不起来不算失败：报错会让调用方以为没选上而重做。
			_ = fold(box)
		}
		return Reply{Done: true}, nil
	}
	open, err := expanded(item)
	if err != nil {
		return Reply{}, err
	}
	if open {
		err := fold(item)
		return Reply{Done: err == nil}, err
	}
	if request.Role != "ComboBox" {
		if done, err := item.act(patternExpand); done || err != nil {
			return Reply{Done: done}, err
		}
	}
	return Reply{}, visible(item)
}

// visible 核对控件已经露出来：没露出来时按位置点，点到的是别的东西。
func visible(item *object) error {
	hidden, err := item.number(elementOffscreen)
	if err != nil || hidden == 0 {
		return err
	}
	return errors.New("这个控件被挡在页面的可见范围外，滚不过去，没有执行。请让用户自己操作这一步。")
}

func choose(request Request) (Reply, error) {
	box, err := find(request)
	if err != nil {
		return Reply{}, err
	}
	defer box.release()
	if err := reveal(box); err != nil {
		return Reply{}, err
	}
	if !request.Clicked {
		if open, err := expanded(box); err != nil || !open {
			return Reply{}, errors.Join(err, visible(box))
		}
	}
	var items []*object
	var facts []Candidate
	for range 8 {
		time.Sleep(settle / 2)
		if items, facts, err = box.descendants(typeListItem); err != nil {
			return Reply{}, err
		}
		if len(items) > 0 {
			break
		}
	}
	if len(items) == 0 {
		return Reply{Opened: true}, nil
	}
	defer releaseAll(items)
	names := make([]string, len(facts))
	for i, fact := range facts {
		names[i] = fact.Name
	}
	index, err := option(names, request.Text)
	if err == nil {
		err = take(items[index])
	}
	time.Sleep(settle)
	_ = fold(box) // 同 press：收不起来不影响选中的结果
	return Reply{Done: err == nil}, err
}

// take 选中一个选项。
func take(item *object) error {
	enabled, err := item.number(elementEnabled)
	if err != nil {
		return err
	}
	if enabled == 0 {
		return errors.New("这个选项现在不能选（灰色），没有改。")
	}
	for _, id := range []uintptr{patternSelection, patternInvoke} {
		if done, err := item.act(id); done || err != nil {
			return err
		}
	}
	return errors.New("这个选项不接受后台选择，没有改。请让用户自己选。")
}

// key 在输入框里按一个键。按键送给窗口里有焦点的地方，所以要确认焦点就在这个输入框里。
// 只看焦点不够：浏览器失去激活后仍说焦点在原处，按键却会被它丢掉，所以没点过时一律先让调用方点一下。
func key(request Request) (Reply, error) {
	pressed, known := strokes[request.Key]
	if !known {
		return Reply{}, errors.New("网页里不能在后台按这个键，没有执行。")
	}
	if !chromium(request.Window) {
		return Reply{}, errors.New("这个软件不接受后台按键，没有执行。请改用按钮，或请用户自己按。")
	}
	item, err := find(request)
	if err != nil {
		return Reply{}, err
	}
	defer item.release()
	if !request.Clicked {
		if err := reveal(item); err != nil {
			return Reply{}, err
		}
		return Reply{}, visible(item)
	}
	for range 6 {
		focused, err := item.number(elementFocused)
		if err != nil {
			return Reply{}, err
		}
		if focused != 0 {
			err := strike(request.Window, pressed)
			return Reply{Done: err == nil}, err
		}
		time.Sleep(settle / 2)
	}
	return Reply{}, errors.New("点了之后光标不在这个输入框里，没有按键。请让用户自己操作这一步。")
}

// 按下之后、松开之前各停一下：网页要先收到按下，才把后面的移动算作拖动；到终点马上松开，有的滑块会当成没到。
const hold = 60 * time.Millisecond

// gone 在上级进程结束（用户按停止、超时、崩溃）后关闭：还没做完的手势要立刻收手。
var gone = make(chan struct{})

var errDialog = errors.New("这个窗口正开着对话框，点不动，没有执行。请先处理那个对话框。")

// pause 停一会儿，上级进程结束时提前返回 false。
func pause(length time.Duration) bool {
	select {
	case <-gone:
		return false
	case <-time.After(length):
		return true
	}
}

// gesture 直接给窗口投递鼠标消息，不动用户的鼠标，窗口被别的窗口挡住时也有效。
// 驱动的双击、右键与拖动走系统的触控笔注入，起点被挡住就不行。只认网页类窗口，其他窗口交回给驱动。
func gesture(request Request) (Reply, error) {
	if !chromium(request.Window) {
		return Reply{}, nil
	}
	if !usable(request.Window) {
		return Reply{}, errDialog
	}
	// 单击只在驱动说窗口被完全挡住时才走这里，见 fill。
	if request.Kind == "click" && asleep(request.Window) {
		return Reply{}, errAsleep
	}
	from, to := request.From, request.To
	send := func(message, buttons uintptr, at Point) error { return mouse(request.Window, message, buttons, at) }
	press := func(message, buttons uintptr) error {
		return calmly(request.Window, func() error {
			// 真正按下前再看一眼：窗口没响应时激活它会卡住，双击的两下之间也有间隔，这期间用户按了停止就不能再点。
			select {
			case <-gone:
				return errors.New("已经停止，没有执行。")
			default:
				return send(message, buttons, from)
			}
		})
	}
	if err := send(mouseMove, 0, from); err != nil {
		return Reply{}, err
	}
	time.Sleep(hold / 2)
	var err error
	var reply Reply
	switch request.Kind {
	case "click":
		err = errors.Join(press(leftDown, leftHeld), send(leftUp, 0, from))
	case "double":
		err = errors.Join(press(leftDown, leftHeld), send(leftUp, 0, from))
		time.Sleep(hold)
		err = errors.Join(err, press(leftDouble, leftHeld), send(leftUp, 0, from))
	case "right":
		busy := shared(request.Window)
		err = errors.Join(press(rightDown, rightHeld), send(rightUp, 0, from))
		reply.Menu = busy && dismiss(request.Window)
	case "hold":
		err = press(leftDown, leftHeld)
		pause(time.Duration(request.Duration) * time.Millisecond)
		err = errors.Join(err, send(leftUp, 0, from))
	case "drag":
		err = press(leftDown, leftHeld)
		began, whole := time.Now(), time.Duration(request.Duration)*time.Millisecond
		for at := from; at != to && pause(stride); {
			at = along(from, to, time.Since(began), whole)
			err = errors.Join(err, send(mouseMove, leftHeld, at))
		}
		// 用户停下了（到了终点还没松手也算）：回到起点再松手，免得滑到一半就算解锁、拖到半路就放下。
		if !pause(hold) {
			to = from
			err = errors.Join(err, send(mouseMove, leftHeld, to))
		}
		// 移动没送到也要松开，不能让网页一直以为按着。
		err = errors.Join(err, send(leftUp, 0, to))
	default:
		return Reply{}, errors.New("不认识的手势。")
	}
	reply.Done = err == nil
	return reply, err
}

// guarded 是驱动正在操作的窗口。驱动在网页类窗口里填写和滚动时，会先禁用窗口几毫秒到几十毫秒，免得它跳到前台；
// 这时被停掉（用户按停止、超时、崩溃），窗口就一直点不动、打不了字。本程序比驱动所在的进程多活一会儿，由它恢复。
// 本来就禁用着的不记：那是软件自己禁用的，比如正开着对话框。
var guarded uintptr

func guard(window uintptr) {
	if guarded = 0; window != 0 && usable(window) {
		guarded = window
	}
}

// restore 在上级进程结束后恢复被它锁住的窗口。
func restore() {
	if guarded != 0 && !usable(guarded) {
		enableWindow.Call(guarded, 1)
	}
}

// connected 第一次要操作控件时才接上系统服务：只请它看着窗口时用不到。没接好就一直算没接好，不带着半套设置往下做。
var connected = sync.OnceValue(connect)

func handle(line []byte) (Reply, error) {
	var request Request
	if err := json.Unmarshal(line, &request); err != nil {
		return Reply{}, err
	}
	if request.Method == "guard" {
		guard(request.Window)
		return Reply{Done: true}, nil
	}
	if request.Method == "wake" {
		return wake(request.Window), nil
	}
	if request.Method == "gesture" {
		return gesture(request)
	}
	if err := connected(); err != nil {
		return Reply{}, err
	}
	switch request.Method {
	case "press":
		return press(request)
	case "choose":
		return choose(request)
	case "key":
		return key(request)
	case "fill":
		return fill(request)
	}
	return Reply{}, errors.New("不认识的请求。")
}

// main 按行收请求、按行答复；上级进程结束后读到结尾，随之退出。
func main() {
	runtime.LockOSThread()
	defer tuck()
	defer restore()
	// 位置按物理像素算，与驱动一致；否则缩放过的屏幕上对不上。
	user.NewProc("SetProcessDpiAwarenessContext").Call(^uintptr(3))
	requests := make(chan []byte)
	// 单独读输入：手势做到一半时也要知道上级进程结束了。上级收到答复才发下一条，不会积压。
	go func() {
		lines := bufio.NewScanner(os.Stdin)
		lines.Buffer(nil, 1<<20)
		for lines.Scan() {
			requests <- bytes.Clone(lines.Bytes())
		}
		close(gone)
		close(requests)
	}()
	replies := json.NewEncoder(os.Stdout)
	replies.SetEscapeHTML(false)
	for line := range requests {
		reply, err := handle(line)
		if err != nil {
			reply = Reply{Error: err.Error()}
		}
		if replies.Encode(reply) != nil {
			return
		}
	}
}
