# 字体

- `noto-sc.woff2`：Noto Sans SC 可变字体（Adobe，SIL Open Font License 1.1），字重轴裁到 400–700，按 GB2312 全部字符加 ASCII、拉丁补充、常用标点与全角符号子集化（约 7800 字）。不在子集里的字由浏览器用系统字体显示。
- `noto-mono.woff2`：Noto Sans Mono Regular（Google，SIL Open Font License 1.1），子集为 ASCII、拉丁补充、常用标点、箭头与制表符。
- 许可原文见 `OFL.txt`。

重新生成（需要 fontTools 与 brotli）：

```bash
python3 -m fontTools.varLib.instancer NotoSansSC-VF.ttf wght=400:700 -o sc-limited.ttf
pyftsubset sc-limited.ttf --text-file=chars.txt --flavor=woff2 --layout-features='*' --output-file=noto-sc.woff2
pyftsubset NotoSansMono-Regular.ttf --unicodes="U+0020-007E,U+00A0-00FF,U+2010-2027,U+2190-2199,U+2500-257F" \
  --flavor=woff2 --layout-features='*' --output-file=noto-mono.woff2
```
