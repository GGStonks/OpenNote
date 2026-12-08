import assert from 'node:assert/strict';
import { wrapLatexDocument } from '../src/services/pdfToLatex';
import { normaliseReply } from '../src/services/vlmService';

// 1. Document normalisation strips model scaffolding while preserving LaTeX body
const rawQwen = `<think>reasoning</think>
\`\`\`latex
\\documentclass[12pt]{article}
\\usepackage{amsmath}
\\begin{document}
\\maketitle
\\section*{Quantum Notes}
The energy is $E = mc^2$.
\\begin{tikzpicture}
\\draw[->] (0,0) -- (2,0);
\\end{tikzpicture}
\\end{document}
\`\`\``;

const norm = normaliseReply(rawQwen, 'document');
assert.ok(!norm.includes('\\documentclass'), 'should strip \\documentclass');
assert.ok(!norm.includes('\\begin{document}'), 'should strip \\begin{document}');
assert.ok(norm.includes('\\section*{Quantum Notes}'), 'should preserve headings');
assert.ok(norm.includes('$E = mc^2$'), 'should preserve inline math');
assert.ok(norm.includes('\\begin{tikzpicture}'), 'should preserve tikz environments');

// 2. wrapLatexDocument produces one compilable document with all page markers and escaped title
const tex = wrapLatexDocument('Exam #1 & Solutions_2026', [
  { pageNo: 1, body: `${norm}\n\\textcolor{#D93025}{red note} \\cancel{term}\n\\hfillCorollary \\hfilll` },
  { pageNo: 2, body: '\\begin{axis}\\addplot {x^2};\\end{axis}' },
]);

assert.ok(tex.startsWith('\\documentclass[11pt]{article}'));
assert.ok(tex.includes('\\usepackage{'));
assert.ok(tex.includes('cancel'), 'should detect cancel package');
assert.ok(tex.includes('pgfplots'), 'should detect pgfplots from axis environment');
assert.ok(tex.includes('\\pgfplotsset{compat=1.18}'));
assert.ok(tex.includes('\\textcolor[HTML]{D93025}{red note}'), 'should rewrite #RRGGBB to [HTML]{RRGGBB}');
assert.ok(!tex.includes('\\textcolor{#D93025}'), 'should leave no bare #RRGGBB xcolor args');
assert.ok(tex.includes('\\hfill Corollary'), 'should insert space after \\hfill before text');
assert.ok(tex.includes('\\hfilll'), 'should leave \\hfilll whole');
assert.ok(tex.includes('\\title{Exam \\#1 \\& Solutions\\_2026}'));
assert.ok(tex.includes('% ----- Page 1 -----'));
assert.ok(tex.includes('% ----- Page 2 -----'));
assert.ok(tex.includes('\\newpage'));
assert.ok(tex.trimEnd().endsWith('\\end{document}'));

console.log('pdfToLatex OK: document normalisation and multi-page wrapping verified');
