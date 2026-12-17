# Inter (invoice PDF font)

Used by `src/finance/invoicePdf.ts` (contract.json#sellerDetails.invoice.pdf). Licence: SIL Open Font License 1.1,
see `OFL.txt` (the licence file of the font package, unchanged). The font declares no Reserved Font Name.

Source: the npm package `inter-ui` 4.1.1 (`web/Inter-{Regular,SemiBold,Bold,ExtraBold}.woff2`), converted to TrueType
and reduced to Latin with fontTools (pdf-lib's own subsetter drops Inter 4 glyphs, so the files are subset beforehand
and embedded whole):

    pyftsubset Inter-<Weight>.ttf --unicodes="U+0020-007E,U+00A0-017F,U+0218-021B,U+02C6,U+02DC,U+2010-2027,U+2030-203A,U+2044,U+20AC,U+2116,U+2122,U+2212,U+2215" --layout-features='kern,tnum' --no-hinting --desubroutinize

A character outside this set is printed as "?" (src/finance/invoicePdf.ts, printable()).
