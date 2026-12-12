# OG image font

`LXGWWenKai-Regular.ttf` is the unmodified LXGW WenKai (霞鹜文楷) Regular font
from [lxgw/LxgwWenKai v1.522](https://github.com/lxgw/LxgwWenKai/releases/tag/v1.522).
It is distributed under the SIL Open Font License in [OFL.txt](./OFL.txt).

The OG renderer embeds this font through Vite's `?inline` asset import. Chinese
headings and descriptions therefore render without system fonts or network font
requests, including during static builds. The Typst example build subsets this
font to the sample text, printable ASCII and punctuation. Its static preview
and live Worker use the same subset. For other characters, readers can open
a local font file in the Worker or explicitly download the full font. The
examples page uses system fonts for its interface.
