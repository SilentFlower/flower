package main

import (
	"strings"
	"testing"
	"time"
)

func TestPick(t *testing.T) {
	rows := []Candidate{
		{Name: "删除", Frame: Frame{10, 100, 40, 20}},
		{Name: "删除", Frame: Frame{10, 140, 40, 20}},
		{Name: "", ID: "sort", Frame: Frame{200, 10, 90, 20}},
	}
	at := func(name, id string, frame *Frame) Target { return Target{Name: name, ID: id, Frame: frame} }
	cases := []struct {
		why  string
		want Target
		hit  int
		err  error
	}{
		{"同名的按位置分", at("删除", "", &Frame{10, 141, 40, 20}), 1, nil},
		{"没有名字的控件，驱动用值代替名字", at("默认排序", "sort", &Frame{200, 10, 90, 20}), 2, nil},
		{"位置对、名字变了", at("恢复", "", &Frame{10, 100, 40, 20}), -1, errGone},
		{"名字对、位置变了", at("删除", "", &Frame{10, 180, 40, 20}), -1, errGone},
		{"没有位置", at("删除", "", nil), -1, errGone},
	}
	for _, c := range cases {
		if hit, err := pick(rows, c.want); hit != c.hit || err != c.err {
			t.Errorf("%s：得到 %d %v", c.why, hit, err)
		}
	}
	if _, err := pick(append(rows, rows[0]), at("删除", "", &Frame{10, 100, 40, 20})); err != errTwins {
		t.Errorf("重叠的两个一样的控件：得到 %v", err)
	}
}

func TestOption(t *testing.T) {
	names := []string{"默认排序", " 从低到高 ", "从高到低", "从高到低"}
	if hit, err := option(names, "从低到高"); hit != 1 || err != nil {
		t.Errorf("得到 %d %v", hit, err)
	}
	if _, err := option(names, "从高到低"); err == nil || !strings.Contains(err.Error(), "几个一样") {
		t.Errorf("重复的选项：得到 %v", err)
	}
	if _, err := option(names, "按时间"); err == nil || !strings.Contains(err.Error(), "默认排序、") {
		t.Errorf("没有的选项要列出可选的：得到 %v", err)
	}
	if _, err := option(make([]string, 200), "x"); err == nil || !strings.HasSuffix(err.Error(), "…") {
		t.Errorf("选项太多要截断：得到 %v", err)
	}
}

func TestAlong(t *testing.T) {
	from, to, whole := Point{845, 906}, Point{1110, 900}, 600*time.Millisecond
	for passed, want := range map[time.Duration]Point{
		0:                       from,
		300 * time.Millisecond:  {977, 903},
		600 * time.Millisecond:  to,
		5000 * time.Millisecond: to,
	} {
		if at := along(from, to, passed, whole); at != want {
			t.Errorf("过了 %v 应在 %v，实际 %v", passed, want, at)
		}
	}
	// 能往回拖、拖出左边界，位置一直朝终点走。
	last := Point{100, 100}
	for passed := time.Duration(0); passed <= whole; passed += stride {
		at := along(Point{100, 100}, Point{-20, 100}, passed, whole)
		if at.X > last.X || last.X-at.X > 4 || at.Y != 100 {
			t.Fatalf("过了 %v 从 %v 跳到 %v", passed, last, at)
		}
		last = at
	}
	if last.X != -20 {
		t.Fatalf("到时间要停在终点：%v", last)
	}
}
