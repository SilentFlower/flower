"""把 office-pptx 技能里的示例代码逐段实跑并核对结果。

用法：<python> -I testing/office-pptx-skill.py <SKILL.md> <已有的空目录>
要用带 python-pptx 的 Python（组件里的那份最准）。改了技能里的代码就要跑一遍。
"""

import os
import re
import sys
import zipfile

from pptx import Presentation
from pptx.util import Cm

source = open(sys.argv[1], encoding="utf-8").read()
os.chdir(sys.argv[2])
editing, pages, making = re.findall(r"```python\n(.*?)```", source, re.S)


def titles(path):
    return [slide.shapes.title.text for slide in Presentation(path).slides]


def deck_of(*names):
    deck = Presentation()
    for name in names:
        deck.slides.add_slide(deck.slide_layouts[5]).shapes.title.text = name
    return deck


# 新做：能保存，标题在标题框里，中文字体设在 ea 上。
exec(compile(making, "制作", "exec"), {})
slide = Presentation("成品.pptx").slides[0]
assert slide.shapes.title.text
assert 'a:ea typeface="微软雅黑"' in slide.part.blob.decode("utf-8")
assert slide.notes_slide.notes_text_frame.text

# 改文字：同一段里多处、跨几段格式、表格与组合里的都改到，没匹配到的字与格式不变。
deck = deck_of("占位")
slide = deck.slides[0]
paragraph = slide.shapes.title.text_frame.paragraphs[0]
paragraph.runs[0].text = "这里是旧"
for value, bold in (("标题和旧标题", None), ("（仅供内部）", True)):
    run = paragraph.add_run()
    run.text, run.font.bold = value, bold
slide.shapes.add_table(1, 1, Cm(2), Cm(6), Cm(10), Cm(2)).table.cell(0, 0).text = "旧标题"
group = slide.shapes.add_group_shape()
group.shapes.add_textbox(Cm(2), Cm(12), Cm(8), Cm(2)).text_frame.text = "旧标题"
slide.notes_slide.notes_text_frame.text = "备注"
deck.save("原件.pptx")
scope = {}
exec(compile(editing, "修改", "exec"), scope)
assert scope["changed"] == 4, scope["changed"]
slide = Presentation("原件-修改.pptx").slides[0]
runs = slide.shapes.title.text_frame.paragraphs[0].runs
assert "".join(run.text for run in runs) == "这里是新标题和新标题（仅供内部）"
assert runs[-1].text == "（仅供内部）" and runs[-1].font.bold
assert [item.text for item in scope["paragraphs"](slide.shapes)][1:] == ["新标题", "新标题"]
assert slide.notes_slide.notes_text_frame.text == "备注"
assert scope["replace"](Presentation("原件.pptx").slides[0].shapes.title.text_frame.paragraphs[0], "没有", "x") == 0

# 加页、删页、调顺序：先删再加、保存后接着改都不丢页，图片跟着复制。
exec(compile(pages, "页面", "exec"), scope)
from PIL import Image

Image.new("RGB", (80, 40), (20, 120, 220)).save("图.png")
deck = deck_of("甲", "乙", "丙")
deck.slides[0].shapes.add_picture("图.png", Cm(2), Cm(6), width=Cm(6))
deck.save("三页.pptx")
deck = Presentation("三页.pptx")
scope["remove"](deck, 1)
scope["duplicate"](deck, deck.slides[0]).shapes.title.text = "丁"
deck.save("先删后加.pptx")
assert titles("先删后加.pptx") == ["甲", "丙", "丁"], titles("先删后加.pptx")
assert Presentation("先删后加.pptx").slides[2].shapes[1].image.size == (80, 40)
scope["move"](deck, 2, 0)
scope["remove"](deck, 1)
scope["add"](deck, deck.slides[1].slide_layout).shapes.title.text = "戊"
deck.save("再改.pptx")
assert titles("再改.pptx") == ["丁", "丙", "戊"], titles("再改.pptx")
# 被删的页还有别的页链接着时仍留在文件里，新加的页不能和它重名；刚打开就加页也一样。
deck = deck_of("目录", "旧页", "丙")
deck.slides[0].shapes.title.click_action.target_slide = deck.slides[1]
deck.save("有链接.pptx")
deck = Presentation("有链接.pptx")
scope["remove"](deck, 1)
scope["add"](deck, deck.slides[0].slide_layout).shapes.title.text = "新页"
deck.save("链接.pptx")
names = zipfile.ZipFile("链接.pptx").namelist()
assert len(names) == len(set(names)), names
assert titles("链接.pptx") == ["目录", "丙", "新页"]
assert Presentation("链接.pptx").slides[0].shapes.title.click_action.target_slide.shapes.title.text == "旧页"
deck = Presentation("三页.pptx")
scope["add"](deck, deck.slide_layouts[5]).shapes.title.text = "丁"
deck.save("直接加.pptx")
assert titles("直接加.pptx") == ["甲", "乙", "丙", "丁"]
print("技能示例代码：制作、改文字、加页删页调顺序，全部通过。")
