#!/usr/bin/env python3
"""tkinter シム内蔵日本語グリフ（12x16 ビットマップ）の生成スクリプト。

収録範囲: かな（ひらがな・カタカナ全字）＋記号＋常用漢字表
（2010年告示、2136字）全体。

生成方法（ホスト側で実行、生成結果は tkinter.py に埋め込む）:

    python3 gen_jp_glyphs.py > jp_glyphs_snippet.py

入力:
- 常用漢字リスト: Unicode Unihan データベースの kJoyoKanji
  プロパティ（値 2010 が現行表の2136字）。Debian の
  unicode-data パッケージでは
  /usr/share/unicode/Unihan_OtherMappings.txt.bz2 にある。
  環境変数 UNIHAN_OTHER_MAPPINGS でパスを上書きできる。
- フォント: Noto Sans CJK JP（Regular）。環境変数 JP_FONT で
  パスを上書きできる。TTC の場合は JP_FONT_INDEX（既定 0）。
- ラスタライズ: Pillow（PIL）で 14px、12x16 セルへ
  オフセット (-1, -4)、輝度しきい値 128 で2値化する。

出力形式: _JP_CHARS（収録文字の文字列）と
_JP_GLYPHS_B64（zlib 圧縮したビットマップの base64）。
ビットマップは1字あたり 16行 x 2バイト（MSB が左、12bit 使用）。

ライセンス: Noto Sans CJK は SIL Open Font License 1.1。
ビットマップ化したグリフデータの再配布は同ライセンスの範囲内。
"""

import base64
import bz2
import os
import sys
import zlib

# かな＋記号（既存収録分を維持する）
KANA_SYMBOLS = (
    "ぁあぃいぅうぇえぉおかがきぎくぐけげこごさざしじすずせぜそぞ"
    "ただちぢっつづてでとどなにぬねのはばぱひびぴふぶぷへべぺほぼぽ"
    "まみむめもゃやゅゆょよらりるれろゎわゐゑをんゔゕゖ"
    "ァアィイゥウェエォオカガキギクグケゲコゴサザシジスズセゼソゾ"
    "タダチヂッツヅテデトドナニヌネノハバパヒビピフブプヘベペホボポ"
    "マミムメモャヤュユョヨラリルレロヮワヰヱヲンヴヵヶヷヸヹヺ"
    "ー・、。！？「」『』（）【】〜…：；％＠"
    "々〆〇"  # 繰り返し記号等
)


def joyo_kanji():
    path = os.environ.get(
        "UNIHAN_OTHER_MAPPINGS",
        "/usr/share/unicode/Unihan_OtherMappings.txt.bz2")
    chars = []
    with bz2.open(path, "rt", encoding="utf-8") as f:
        for line in f:
            parts = line.rstrip("\n").split("\t")
            if len(parts) == 3 and parts[1] == "kJoyoKanji" \
                    and parts[2] == "2010":
                chars.append(chr(int(parts[0][2:], 16)))
    if len(chars) != 2136:
        raise SystemExit(
            f"常用漢字が2136字でない: {len(chars)}字 ({path})")
    return chars


def main():
    from PIL import Image, ImageDraw, ImageFont

    chars = []
    seen = set()
    for ch in list(KANA_SYMBOLS) + joyo_kanji():
        if ch not in seen:
            seen.add(ch)
            chars.append(ch)

    font_path = os.environ.get(
        "JP_FONT",
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc")
    font_index = int(os.environ.get("JP_FONT_INDEX", "0"))
    font = ImageFont.truetype(font_path, 14, index=font_index)

    bitmap = bytearray()
    empty = []
    for ch in chars:
        img = Image.new("L", (12, 16), 0)
        draw = ImageDraw.Draw(img)
        draw.text((-1, -4), ch, font=font, fill=255)
        pixels = list(img.getdata())
        if not any(v >= 128 for v in pixels):
            empty.append(ch)
        for y in range(16):
            bits = 0
            for x in range(12):
                if pixels[y * 12 + x] >= 128:
                    bits |= 0x800 >> x
            bitmap += bytes((bits >> 8, bits & 0xFF))
    if empty:
        raise SystemExit(f"空グリフ: {''.join(empty)}")

    compressed = zlib.compress(bytes(bitmap), 9)
    b64 = base64.b64encode(compressed).decode("ascii")
    print(f"# 収録 {len(chars)}字、ビットマップ {len(bitmap)} バイト、"
          f"zlib 後 {len(compressed)} バイト、base64 {len(b64)} 文字",
          file=sys.stderr)
    print(f"_JP_CHARS = {''.join(chars)!r}")
    print("_JP_GLYPHS_B64 = (")
    for i in range(0, len(b64), 76):
        print(f"    {b64[i:i + 76]!r}")
    print(")")


if __name__ == "__main__":
    main()
