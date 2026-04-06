/**
 * Minimal IDocument implementation that wraps a plain string.
 *
 * Exposes exactly the methods used by the ported JavaHeuristicScanner
 * and JavaIndenter.  Partition detection (for isDefaultPartition) is done
 * by a one-pass scan at construction time that marks every character as one
 * of: DEFAULT, STRING, CHAR_LITERAL, LINE_COMMENT, BLOCK_COMMENT.
 */

export const DEFAULT_CONTENT_TYPE = '__dftl_partition_content_type';

const enum PartType { DEFAULT = 0, STRING = 1, CHAR = 2, LINE_COMMENT = 3, BLOCK_COMMENT = 4 }

export interface IRegion {
  getOffset(): number;
  getLength(): number;
}

class SimpleRegion implements IRegion {
  constructor(private offset: number, private length: number) {}
  getOffset() { return this.offset; }
  getLength() { return this.length; }
}

export interface ITypedRegion extends IRegion {
  getType(): string;
}

class SimpleTypedRegion extends SimpleRegion implements ITypedRegion {
  constructor(offset: number, length: number, private type: string) { super(offset, length); }
  getType() { return this.type; }
}

export class SimpleDocument {
  private text: string;
  /** Per-character partition type (computed once). */
  private partTypes: Uint8Array;
  /** Offset of the first character of each line. */
  private lineStarts: number[];

  constructor(text: string) {
    this.text = text;
    this.partTypes = this.computePartitions(text);
    this.lineStarts = this.computeLineStarts(text);
  }

  // ── IDocument API ──────────────────────────────────────────────────────────

  getLength(): number { return this.text.length; }

  getChar(offset: number): string {
    if (offset < 0 || offset >= this.text.length) throw new Error(`BadLocation: ${offset}`);
    return this.text[offset]!;
  }

  get(offset: number, length: number): string {
    if (offset < 0 || offset + length > this.text.length) throw new Error(`BadLocation: ${offset},${length}`);
    return this.text.slice(offset, offset + length);
  }

  getLineOfOffset(offset: number): number {
    if (offset < 0 || offset > this.text.length) throw new Error(`BadLocation: ${offset}`);
    let lo = 0, hi = this.lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.lineStarts[mid]! <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  getLineOffset(line: number): number {
    if (line < 0 || line >= this.lineStarts.length) throw new Error(`BadLocation line: ${line}`);
    return this.lineStarts[line]!;
  }

  getLineLength(line: number): number {
    if (line < 0 || line >= this.lineStarts.length) throw new Error(`BadLocation line: ${line}`);
    const start = this.lineStarts[line]!;
    const end = line + 1 < this.lineStarts.length ? this.lineStarts[line + 1]! : this.text.length;
    return end - start;
  }

  getLineInformationOfOffset(offset: number): IRegion {
    const line = this.getLineOfOffset(offset);
    return this.getLineInformation(line);
  }

  getLineInformation(line: number): IRegion {
    const start = this.getLineOffset(line);
    const rawLen = this.getLineLength(line);
    // Strip trailing line delimiter from the length (Eclipse convention)
    let len = rawLen;
    if (len > 0 && this.text[start + len - 1] === '\n') {
      len--;
      if (len > 0 && this.text[start + len - 1] === '\r') len--;
    }
    return new SimpleRegion(start, len);
  }

  // ── Partition API ──────────────────────────────────────────────────────────

  isDefaultPartition(offset: number): boolean {
    if (offset < 0 || offset >= this.partTypes.length) return true;
    return this.partTypes[offset] === PartType.DEFAULT;
  }

  /**
   * Returns a TypedRegion describing the partition that contains `offset`.
   * The region spans the contiguous run of the same partition type.
   */
  getPartition(offset: number): ITypedRegion {
    if (offset < 0 || offset >= this.partTypes.length) {
      return new SimpleTypedRegion(offset, 0, DEFAULT_CONTENT_TYPE);
    }
    const type = this.partTypes[offset]!;
    // Find start of this run
    let start = offset;
    while (start > 0 && this.partTypes[start - 1] === type) start--;
    // Find end of this run
    let end = offset + 1;
    while (end < this.partTypes.length && this.partTypes[end] === type) end++;
    const typeName = type === PartType.DEFAULT ? DEFAULT_CONTENT_TYPE : `__java_partition_${type}`;
    return new SimpleTypedRegion(start, end - start, typeName);
  }

  // ── private helpers ────────────────────────────────────────────────────────

  private computePartitions(src: string): Uint8Array {
    const n = src.length;
    const types = new Uint8Array(n); // 0 = DEFAULT by default

    let i = 0;
    while (i < n) {
      const ch = src[i]!;

      // Line comment
      if (ch === '/' && i + 1 < n && src[i + 1] === '/') {
        const start = i;
        while (i < n && src[i] !== '\n') {
          types[i] = PartType.LINE_COMMENT;
          i++;
        }
        continue;
      }

      // Block comment
      if (ch === '/' && i + 1 < n && src[i + 1] === '*') {
        types[i] = PartType.BLOCK_COMMENT;
        types[i + 1] = PartType.BLOCK_COMMENT;
        i += 2;
        while (i < n) {
          if (src[i] === '*' && i + 1 < n && src[i + 1] === '/') {
            types[i] = PartType.BLOCK_COMMENT;
            types[i + 1] = PartType.BLOCK_COMMENT;
            i += 2;
            break;
          }
          types[i] = PartType.BLOCK_COMMENT;
          i++;
        }
        continue;
      }

      // String literal
      if (ch === '"') {
        types[i] = PartType.STRING;
        i++;
        while (i < n) {
          types[i] = PartType.STRING;
          if (src[i] === '\\') { i += 2; continue; }
          if (src[i] === '"') { i++; break; }
          i++;
        }
        continue;
      }

      // Char literal
      if (ch === '\'') {
        types[i] = PartType.CHAR;
        i++;
        while (i < n) {
          types[i] = PartType.CHAR;
          if (src[i] === '\\') { i += 2; continue; }
          if (src[i] === '\'') { i++; break; }
          i++;
        }
        continue;
      }

      // DEFAULT
      i++;
    }
    return types;
  }

  private computeLineStarts(src: string): number[] {
    const starts: number[] = [0];
    for (let i = 0; i < src.length; i++) {
      if (src[i] === '\n') starts.push(i + 1);
    }
    return starts;
  }
}
