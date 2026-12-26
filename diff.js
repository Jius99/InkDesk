'use strict';

// 零依赖中文正文双版比对引擎（段落对齐 + 中文词级行内差异 + 语义合并）。
// 参考 kpdecker/jsdiff (BSD-3-Clause) 与 google/diff-match-patch (Apache-2.0) 的 LCS 与语义清理思路，
// 利用内置 Intl.Segmenter('zh-CN') 实现中文自然词粒度的清晰高亮，无第三方依赖。

const zhSeg = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter('zh-CN', { granularity: 'word' })
  : null;

function tokenizeText(str) {
  const s = String(str || '');
  if (!s) return [];
  let tokens;
  if (zhSeg) {
    tokens = [];
    for (const part of zhSeg.segment(s)) tokens.push(part.segment);
  } else {
    tokens = Array.from(s);
  }
  // 超长段落降级为分句粒度，防止 LCS 矩阵过大阻塞主线程
  if (tokens.length > 900) {
    const clauses = s.match(/[^，。！？；：、\n]+[，。！？；：、\n]*/g);
    if (clauses && clauses.length <= 900) return clauses;
    // 极端超长无标点段落按块切分
    const step = Math.ceil(tokens.length / 600);
    const chunked = [];
    for (let i = 0; i < tokens.length; i += step) chunked.push(tokens.slice(i, i + step).join(''));
    return chunked;
  }
  return tokens;
}

// 线性空间友好 + 边界裁剪的 LCS 回溯，返回 [{ op: 'eq'|'del'|'ins', items: [...] }]
function lcsDiff(a, b, eqFn = (x, y) => x === y) {
  let start = 0;
  let endA = a.length;
  let endB = b.length;
  while (start < endA && start < endB && eqFn(a[start], b[start])) start++;
  while (endA > start && endB > start && eqFn(a[endA - 1], b[endB - 1])) { endA--; endB--; }

  const out = [];
  if (start > 0) out.push({ op: 'eq', a: a.slice(0, start), b: b.slice(0, start) });

  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const n = midA.length;
  const m = midB.length;

  if (n === 0 && m > 0) {
    out.push({ op: 'ins', a: [], b: midB });
  } else if (m === 0 && n > 0) {
    out.push({ op: 'del', a: midA, b: [] });
  } else if (n > 0 && m > 0) {
    if (n * m > 450000) {
      // 超大规模安全回退，保证实时响应
      out.push({ op: 'del', a: midA, b: [] });
      out.push({ op: 'ins', a: [], b: midB });
    } else {
      const cols = m + 1;
      const dp = new Int32Array((n + 1) * cols);
      for (let i = n - 1; i >= 0; i--) {
        const rowOff = i * cols;
        const nextOff = (i + 1) * cols;
        for (let j = m - 1; j >= 0; j--) {
          if (eqFn(midA[i], midB[j])) {
            dp[rowOff + j] = dp[nextOff + j + 1] + 1;
          } else {
            const down = dp[nextOff + j];
            const right = dp[rowOff + j + 1];
            dp[rowOff + j] = down >= right ? down : right;
          }
        }
      }
      let i = 0, j = 0;
      const pushOp = (op, itemA, itemB) => {
        const last = out[out.length - 1];
        if (last && last.op === op) {
          if (itemA !== undefined) last.a.push(itemA);
          if (itemB !== undefined) last.b.push(itemB);
        } else {
          out.push({ op, a: itemA !== undefined ? [itemA] : [], b: itemB !== undefined ? [itemB] : [] });
        }
      };
      while (i < n && j < m) {
        if (eqFn(midA[i], midB[j])) {
          pushOp('eq', midA[i], midB[j]);
          i++; j++;
        } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
          pushOp('del', midA[i], undefined);
          i++;
        } else {
          pushOp('ins', undefined, midB[j]);
          j++;
        }
      }
      while (i < n) { pushOp('del', midA[i], undefined); i++; }
      while (j < m) { pushOp('ins', undefined, midB[j]); j++; }
    }
  }

  if (endA < a.length) {
    const tailA = a.slice(endA);
    const tailB = b.slice(endB);
    const last = out[out.length - 1];
    if (last && last.op === 'eq') { last.a.push(...tailA); last.b.push(...tailB); }
    else out.push({ op: 'eq', a: tailA, b: tailB });
  }
  return out;
}

// 轻量语义清理：把夹在两段差异之间仅 1 个字的偶合相同字（如「的」「了」「，」）合并进周围差异块，提升中文阅读连贯性
function cleanupInlineSegments(segs) {
  const merged = [];
  for (const s of segs) {
    if (!s.text) continue;
    const prev = merged[merged.length - 1];
    if (prev && prev.op === s.op) prev.text += s.text;
    else merged.push({ op: s.op, text: s.text });
  }
  const out = [];
  for (let i = 0; i < merged.length; i++) {
    const cur = merged[i];
    if (cur.op === 'eq' && Array.from(cur.text).length <= 1 && i > 0 && i < merged.length - 1) {
      const prev = out[out.length - 1];
      const next = merged[i + 1];
      if (prev && prev.op !== 'eq' && next && next.op !== 'eq') {
        out.push({ op: 'del', text: cur.text });
        out.push({ op: 'ins', text: cur.text });
        continue;
      }
    }
    out.push(cur);
  }
  // 再次合并相邻同类，并将连续 del/ins 归一化为 del 在前 ins 在后
  const final = [];
  let delBuf = '', insBuf = '';
  const flushChange = () => {
    if (delBuf) final.push({ op: 'del', text: delBuf });
    if (insBuf) final.push({ op: 'ins', text: insBuf });
    delBuf = ''; insBuf = '';
  };
  for (const s of out) {
    if (s.op === 'eq') {
      flushChange();
      const prev = final[final.length - 1];
      if (prev && prev.op === 'eq') prev.text += s.text;
      else final.push({ op: 'eq', text: s.text });
    } else if (s.op === 'del') delBuf += s.text;
    else insBuf += s.text;
  }
  flushChange();
  return final;
}

function diffInline(leftStr, rightStr) {
  const a = tokenizeText(leftStr);
  const b = tokenizeText(rightStr);
  const raw = lcsDiff(a, b);
  const segs = [];
  for (const h of raw) {
    if (h.op === 'eq') segs.push({ op: 'eq', text: h.a.join('') });
    else if (h.op === 'del') segs.push({ op: 'del', text: h.a.join('') });
    else segs.push({ op: 'ins', text: h.b.join('') });
  }
  return cleanupInlineSegments(segs);
}

function splitParagraphs(text) {
  const clean = String(text || '').replace(/\r\n?/g, '\n');
  if (!clean) return [];
  return clean.split('\n');
}

function bigramSet(s) {
  const chars = Array.from(String(s || '').replace(/\s+/g, ''));
  const set = new Set();
  if (chars.length === 1) { set.add(chars[0]); return set; }
  for (let i = 0; i < chars.length - 1; i++) set.add(chars[i] + chars[i + 1]);
  return set;
}

function textSimilarity(a, b) {
  const sa = String(a || '').trim();
  const sb = String(b || '').trim();
  if (!sa && !sb) return 1;
  if (!sa || !sb) return 0;
  if (sa === sb) return 1;
  const ba = bigramSet(sa), bb = bigramSet(sb);
  let inter = 0;
  for (const g of ba) if (bb.has(g)) inter++;
  return (2 * inter) / (ba.size + bb.size || 1);
}

function countChars(s) {
  return String(s || '').replace(/\s/g, '').length;
}

/**
 * 对比两版中文正文（如左侧 GPT 版与右侧 Gemini 版），返回对齐的逐段差异与统计信息。
 */
function compareTexts(leftText, rightText) {
  const leftParas = splitParagraphs(leftText);
  const rightParas = splitParagraphs(rightText);
  const rawBlocks = lcsDiff(leftParas, rightParas, (x, y) => x.trim() === y.trim());

  const rows = [];
  let idx = 0, diffSeq = 0;
  let equalCount = 0, changedCount = 0, leftOnlyCount = 0, rightOnlyCount = 0;

  for (let bi = 0; bi < rawBlocks.length; bi++) {
    const blk = rawBlocks[bi];
    if (blk.op === 'eq') {
      for (let k = 0; k < blk.a.length; k++) {
        const l = blk.a[k], r = blk.b[k];
        if (!l.trim() && !r.trim()) {
          rows.push({ index: idx++, type: 'blank', left: '', right: '', diffIndex: 0 });
          continue;
        }
        equalCount++;
        rows.push({ index: idx++, type: 'equal', left: l, right: r, diffIndex: 0 });
      }
      continue;
    }

    // 将紧邻的 del + ins 块收集起来做段落配对（忽略纯空行配对干扰）
    let delList = [], insList = [];
    if (blk.op === 'del') {
      delList = blk.a.filter(s => s.trim() !== '');
      if (bi + 1 < rawBlocks.length && rawBlocks[bi + 1].op === 'ins') {
        insList = rawBlocks[bi + 1].b.filter(s => s.trim() !== '');
        bi++;
      }
    } else if (blk.op === 'ins') {
      insList = blk.b.filter(s => s.trim() !== '');
    }

    // 贪心配对相邻改写段：优先配对顺序一致且有相似度的段落，纯新增/纯删除保持独立
    let li = 0, ri = 0;
    while (li < delList.length || ri < insList.length) {
      if (li < delList.length && ri < insList.length) {
        const lStr = delList[li], rStr = insList[ri];
        const simCur = textSimilarity(lStr, rStr);
        const simNextR = ri + 1 < insList.length ? textSimilarity(lStr, insList[ri + 1]) : 0;
        const simNextL = li + 1 < delList.length ? textSimilarity(delList[li + 1], rStr) : 0;
        if (simCur < 0.14 && simNextR >= 0.32 && simNextR > simCur + 0.18) {
          rightOnlyCount++;
          rows.push({ index: idx++, type: 'right_only', left: '', right: rStr, diffIndex: ++diffSeq, segments: [{ op: 'ins', text: rStr }] });
          ri++;
        } else if (simCur < 0.14 && simNextL >= 0.32 && simNextL > simCur + 0.18) {
          leftOnlyCount++;
          rows.push({ index: idx++, type: 'left_only', left: lStr, right: '', diffIndex: ++diffSeq, segments: [{ op: 'del', text: lStr }] });
          li++;
        } else {
          changedCount++;
          rows.push({
            index: idx++, type: 'changed', left: lStr, right: rStr, diffIndex: ++diffSeq,
            similarity: Math.round(simCur * 100),
            segments: diffInline(lStr, rStr),
          });
          li++; ri++;
        }
      } else if (li < delList.length) {
        const lStr = delList[li++];
        leftOnlyCount++;
        rows.push({ index: idx++, type: 'left_only', left: lStr, right: '', diffIndex: ++diffSeq, segments: [{ op: 'del', text: lStr }] });
      } else {
        const rStr = insList[ri++];
        rightOnlyCount++;
        rows.push({ index: idx++, type: 'right_only', left: '', right: rStr, diffIndex: ++diffSeq, segments: [{ op: 'ins', text: rStr }] });
      }
    }
  }

  const leftWords = countChars(leftText);
  const rightWords = countChars(rightText);
  const overallSim = Math.round(textSimilarity(leftText, rightText) * 100);
  const separator = (/\n[ \t]*\n/.test(String(leftText || '')) || /\n[ \t]*\n/.test(String(rightText || ''))) ? '\n\n' : '\n';

  return {
    rows,
    separator,
    stats: {
      leftWords,
      rightWords,
      equal: equalCount,
      changed: changedCount,
      leftOnly: leftOnlyCount,
      rightOnly: rightOnlyCount,
      totalDiffs: changedCount + leftOnlyCount + rightOnlyCount,
      similarity: overallSim,
    },
  };
}

/**
 * 按逐段采纳结果合成最终正文。picks 为 { [rowIndex]: 'left' | 'right' | 'both' | 'skip' }，默认采纳 fallback（'left' | 'right'）。
 */
function buildMergedText(rows, picks = {}, fallback = 'left', separator) {
  const sep = separator || (rows.some(r => r.type === 'blank') ? '\n\n' : '\n');
  const paras = [];
  for (const row of rows) {
    if (row.type === 'blank') continue;
    if (row.type === 'equal') {
      paras.push(row.left);
      continue;
    }
    const pick = picks[row.index] || picks[String(row.index)] || fallback;
    if (pick === 'skip') continue;
    if (pick === 'left') {
      if (row.left) paras.push(row.left);
    } else if (pick === 'right') {
      if (row.right) paras.push(row.right);
    } else if (pick === 'both') {
      if (row.left) paras.push(row.left);
      if (row.right) paras.push(row.right);
    }
  }
  return paras.join(sep);
}

module.exports = { compareTexts, diffInline, buildMergedText, textSimilarity };
