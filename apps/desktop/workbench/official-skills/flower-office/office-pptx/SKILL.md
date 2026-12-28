---
name: office-pptx
description: 制作新的 PPT，或修改已有的 PPT（.pptx）：按资料做演示文稿、改文字、换图、加页删页、调整版式。用户要做或改 PPT、幻灯片、演示文稿、宣传页时使用；只看内容时不用。
---

# 制作和修改 PPT

用 python-pptx 写脚本生成文件，再把页面转成图片自己看一遍。文字、表格、图表都要能在 PowerPoint 里继续编辑，不要整页贴图。

## 1. 动手之前

- 没有 `prepare_python` 工具时（只读、计划模式），只能给提纲或修改建议，说明要切换权限才能生成文件。
- 改已有的 PPT：先用 `read_text_file` 读文字，用 `view_document` 看画面，弄清要改哪几页、哪些不能动。
- 做新的 PPT：先定下给谁看、几页、每页一句结论。缺关键信息时一次问清；数据、案例、联系方式只用资料里有的，缺的写「待补充」，不要编。
- 用户给了模板或以前的 PPT，就打开那份改，沿用它的版式、颜色和字体，不要另起一套。
- 旧版 `.ppt` 打不开，请用户另存为 `.pptx`。

调用 `prepare_python`，按它给的写法运行脚本。脚本用 `write_file` 写进工作区，文件名用英文，如 `make_deck.py`。

结果另存为新文件，不覆盖原件，除非用户明确要求。图片只用本地文件。

## 2. 修改已有的 PPT

只改要改的地方，其余原样保留；重建整页会丢掉动画、SmartArt 和备注。同一句话常被拆成几段格式不同的文字（run），替换时保住格式：

```python
from pptx import Presentation
from pptx.enum.shapes import MSO_SHAPE_TYPE

def paragraphs(shapes):
    """逐个取出文字段落，包括组合与表格里的。"""
    for shape in shapes:
        if shape.shape_type == MSO_SHAPE_TYPE.GROUP:
            yield from paragraphs(shape.shapes)
        elif shape.has_text_frame:
            yield from shape.text_frame.paragraphs
        elif getattr(shape, "has_table", False):
            for row in shape.table.rows:
                for cell in row.cells:
                    yield from cell.text_frame.paragraphs

def replace(paragraph, old, new):
    """替换段落里的全部匹配，返回替换了几处；只动匹配到的字，其余文字与格式不变。"""
    count = start = 0
    while (at := "".join(run.text for run in paragraph.runs).find(old, start)) >= 0:
        end, position, first = at + len(old), 0, True
        for run in paragraph.runs:
            size = len(run.text)
            left, right = max(at - position, 0), min(end - position, size)
            if left < right:
                run.text = run.text[:left] + (new if first else "") + run.text[right:]
                first = False
            position += size
        count, start = count + 1, at + len(new)
    return count

deck = Presentation("原件.pptx")
changed = sum(replace(item, "旧标题", "新标题") for slide in deck.slides for item in paragraphs(slide.shapes))
print("改了", changed, "处")
deck.save("原件-修改.pptx")
```

改了 0 处说明没找到，先打印段落内容核对，不要当作改好了。

加页、删页、调顺序。加页一律用下面的 `add` 或 `duplicate`，不要直接用 `deck.slides.add_slide`：它按页数起文件名，删过页后会和已有的页重名，保存后丢页。改完重新打开，核对页数和每页标题。

```python
import copy

RELATION = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"

def add(deck, layout):
    """加一页，用没有占用的文件名。"""
    slides = deck.slides  # 第一次取用时会重排文件名，要在取新名字之前
    name = deck.part.package.next_partname("/ppt/slides/slide%d.xml")
    slide = slides.add_slide(layout)
    slide.part.partname = name
    return slide

def duplicate(deck, source):
    """复制一页放到最后，连同图片；含图表、SmartArt、音视频的页不要这样复制。"""
    target = add(deck, source.slide_layout)
    for shape in list(target.shapes):
        shape._element.getparent().remove(shape._element)
    renamed = {}
    for key, item in source.part.rels.items():
        if item.reltype.endswith(("/slideLayout", "/notesSlide")):
            continue
        renamed[key] = (
            target.part.relate_to(item.target_ref, item.reltype, is_external=True)
            if item.is_external
            else target.part.relate_to(item.target_part, item.reltype)
        )
    for shape in source.shapes:
        element = copy.deepcopy(shape._element)
        for node in element.iter():
            for name, value in node.attrib.items():
                if name.startswith(RELATION) and value in renamed:
                    node.set(name, renamed[value])
        target.shapes._spTree.append(element)
    return target

def move(deck, old, new):
    """把第 old 页移到第 new 页，从 0 开始。"""
    pages = deck.slides._sldIdLst
    page = pages[old]
    pages.remove(page)
    pages.insert(new, page)

def remove(deck, index):
    """删掉第 index 页，从 0 开始。别的页有链接跳到它时，先去掉那些链接。"""
    pages = deck.slides._sldIdLst
    deck.part.drop_rel(pages[index].rId)
    pages.remove(pages[index])
```

## 3. 制作新的 PPT

版式：

- 16:9，宽 33.87 厘米、高 19.05 厘米；四周留 1.5 厘米以上。
- 一页只讲一件事，标题直接写结论（「三季度退货率降到 2.1%」，不写「退货情况」）。
- 标题 28～32 号，正文 16～20 号，注释不小于 12 号。全篇一种主色、一种强调色，其余用深灰和浅灰。
- 不要每页都是标题加圆点：对比用两栏，数字用大字，步骤用横排，明细用表格，趋势用图表。
- 放得下再放：一个汉字宽约等于字号，一行字数约为「文本框宽度（磅）÷ 字号」，行高约为字号的 1.4 倍（1 厘米 = 28.35 磅）。算下来超出就删字或分页，不要缩小字号硬塞。

标题用版式自带的标题框，大纲和朗读软件才读得到。中文字体要单独设置，只设 `font.name` 对中文不起作用：

```python
from pptx import Presentation
from pptx.chart.data import CategoryChartData
from pptx.dml.color import RGBColor
from pptx.enum.chart import XL_CHART_TYPE, XL_LABEL_POSITION
from pptx.enum.shapes import MSO_SHAPE
from pptx.enum.text import MSO_ANCHOR
from pptx.oxml.ns import qn
from pptx.util import Cm, Pt

FONT = "微软雅黑"
DARK, GRAY, MAIN = "1F2937", "6B7280", "1D4ED8"

def style(font, size, color=DARK, bold=False):
    font.size, font.bold, font.name = Pt(size), bold, FONT
    font.color.rgb = RGBColor.from_string(color)
    latin = font._element.find(qn("a:latin"))
    for old in font._element.findall(qn("a:ea")):
        font._element.remove(old)
    latin.addnext(latin.makeelement(qn("a:ea"), {"typeface": FONT}))

def write(frame, lines, size, color=DARK, bold=False):
    frame.word_wrap = True
    frame.margin_left = frame.margin_right = frame.margin_top = frame.margin_bottom = 0
    for index, line in enumerate(lines):
        paragraph = frame.paragraphs[0] if index == 0 else frame.add_paragraph()
        paragraph.space_after = Pt(size * 0.4)
        run = paragraph.add_run()
        run.text = line
        style(run.font, size, color, bold)

def page(deck, title):
    slide = deck.slides.add_slide(deck.slide_layouts[5])  # 只有标题的版式
    box = slide.shapes.title
    box.left, box.top, box.width, box.height = Cm(1.8), Cm(1.2), Cm(30.2), Cm(1.8)
    box.text_frame.vertical_anchor = MSO_ANCHOR.MIDDLE
    write(box.text_frame, [title], 28, bold=True)
    box.text_frame.paragraphs[0].alignment = 1  # 靠左
    return slide

def text(slide, left, top, width, height, lines, size=18, **options):
    box = slide.shapes.add_textbox(Cm(left), Cm(top), Cm(width), Cm(height))
    write(box.text_frame, lines, size, **options)
    return box

deck = Presentation()
deck.slide_width, deck.slide_height = Cm(33.87), Cm(19.05)

slide = page(deck, "三季度退货率降到 2.1%，主要靠包装改进")
card = slide.shapes.add_shape(MSO_SHAPE.RECTANGLE, Cm(1.8), Cm(4), Cm(9), Cm(12.5))
card.fill.solid()
card.fill.fore_color.rgb = RGBColor.from_string("EFF6FF")
card.line.fill.background()
text(slide, 2.8, 5, 7, 3, ["2.1%"], 54, color=MAIN, bold=True)
text(slide, 2.8, 8.5, 7, 6, ["三季度退货率", "二季度为 3.4%"], 18, color=GRAY)

data = CategoryChartData()
data.categories = ["一季度", "二季度", "三季度"]
data.add_series("退货率（%）", (3.8, 3.4, 2.1))
chart = slide.shapes.add_chart(XL_CHART_TYPE.COLUMN_CLUSTERED, Cm(12), Cm(4), Cm(20), Cm(12.5), data).chart
chart.has_legend = False
chart.has_title = False
style(chart.font, 14, GRAY)
plot = chart.plots[0]
plot.gap_width = 80
plot.has_data_labels = True
plot.data_labels.position = XL_LABEL_POSITION.OUTSIDE_END
plot.series[0].format.fill.solid()
plot.series[0].format.fill.fore_color.rgb = RGBColor.from_string(MAIN)
chart.value_axis.visible = False
chart.value_axis.has_major_gridlines = False
text(slide, 1.8, 17.3, 30.2, 1, ["数据来源：售后系统，单位 %"], 12, color=GRAY)

slide.notes_slide.notes_text_frame.text = "讲稿写在备注里。"
deck.save("成品.pptx")
```

表格用 `slide.shapes.add_table(行, 列, 左, 上, 宽, 高).table`，逐格用 `write(cell.text_frame, …)`。放图片只给宽或高其中一个，比例才不会变：`slide.shapes.add_picture("图.png", Cm(左), Cm(上), width=Cm(宽))`。

## 4. 检查和交付

1. 运行脚本后用 `view_document` 看成品，一次最多 6 页，新做的每页都看，修改的看改过的页。
2. 逐页核对：文字有没有超出框、换行后压住别的内容、被裁掉；图片有没有变形；颜色是否看得清；各页边距是否一致；数字与资料是否相符。
3. 有问题就改脚本重新生成，最多返工两轮；还没解决的如实告诉用户。
4. 没有 `view_document`，或它说没看成时，告诉用户排版没有看过画面，请 TA 打开检查。

交付时写明做了几页或改了哪几处、哪些内容待补充，成品路径用反引号写出，用户可以直接点开。脚本留在工作区方便以后再改，提一句可以删掉。
