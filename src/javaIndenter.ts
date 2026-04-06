/**
 * Faithful TypeScript port of Eclipse JDT's JavaIndenter.java
 * (eclipse-jdt/eclipse.jdt.ui @ fe10342)
 *
 * Adaptations:
 *  - IJavaProject / CorePrefs → hardcoded defaults matching Eclipse standalone mode
 *    (with prefUseTabs=false and prefTabChar=SPACE for VS Code insertSpaces:true projects)
 *  - BadLocationException → try/catch, return NOT_FOUND or safe fallback
 *  - StringBuffer → our StringBuffer class
 *  - DocumentCharacterIterator → simple string slice
 *  - isStringContinuation / isSecondLineOfStringContinuation → simplified stubs
 *    (text block / string concat deep-align is rarely needed for plain indentation)
 */

import { SimpleDocument } from './simpleDocument';
import { JavaHeuristicScanner, NOT_FOUND, UNBOUND } from './javaHeuristicScanner';
import * as Sym from './symbols';

// ── StringBuffer (replaces Java's java.lang.StringBuffer) ─────────────────

export class StringBuffer {
  private buf: string;
  constructor(s: string = '') { this.buf = s; }
  append(s: string | StringBuffer): this {
    this.buf += typeof s === 'string' ? s : s.toString();
    return this;
  }
  length() { return this.buf.length; }
  charAt(i: number) { return this.buf[i]!; }
  toString() { return this.buf; }
  delete(start: number, end: number): this {
    this.buf = this.buf.slice(0, start) + this.buf.slice(end);
    return this;
  }
  setLength(n: number) { this.buf = this.buf.slice(0, n); }
}

// ── CorePrefs (Eclipse standalone defaults, space-based) ──────────────────
// These mirror the values in CorePrefs when isStandalone() == true,
// except prefUseTabs / prefTabChar which we override to use spaces.

const SPACE = 'space';
const TAB   = 'tab';

interface CorePrefs {
  prefUseTabs: boolean;
  prefTabSize: number;
  prefIndentationSize: number;
  prefArrayDimensionsDeepIndent: boolean;
  prefArrayIndent: number;
  prefArrayDeepIndent: boolean;
  prefTernaryDeepAlign: boolean;
  prefTernaryIndent: number;
  prefCaseIndent: number;
  prefCaseBlockIndent: number;
  prefSimpleIndent: number;
  prefBracketIndent: number;
  prefMethodDeclDeepIndent: boolean;
  prefMethodDeclIndent: number;
  prefMethodCallDeepIndent: boolean;
  prefMethodCallIndent: number;
  prefParenthesisDeepIndent: boolean;
  prefParenthesisIndent: number;
  prefBlockIndent: number;
  prefMethodBodyIndent: number;
  prefTypeIndent: number;
  prefIndentBracesForBlocks: boolean;
  prefIndentBracesForArrays: boolean;
  prefIndentBracesForMethods: boolean;
  prefIndentBracesForTypes: boolean;
  prefContinuationIndent: number;
  prefHasGenerics: boolean;
  prefTabChar: string;
}

function makePrefs(tabSize: number, useSpaces: boolean): CorePrefs {
  const prefContinuationIndent = 2;
  const prefBlockIndent        = 1;
  const prefIndentBracesForBlocks = false;
  return {
    prefUseTabs:                  !useSpaces,
    prefTabSize:                  tabSize,
    prefIndentationSize:          tabSize,
    prefArrayDimensionsDeepIndent:true,
    prefContinuationIndent,
    prefBlockIndent,
    prefArrayIndent:              prefContinuationIndent,
    prefArrayDeepIndent:          true,
    prefTernaryDeepAlign:         false,
    prefTernaryIndent:            prefContinuationIndent,
    prefCaseIndent:               0,
    prefCaseBlockIndent:          prefBlockIndent,
    prefIndentBracesForBlocks,
    prefSimpleIndent:             prefIndentBracesForBlocks && prefBlockIndent === 0 ? 1 : prefBlockIndent,
    prefBracketIndent:            prefBlockIndent,
    prefMethodDeclDeepIndent:     true,
    prefMethodDeclIndent:         1,
    prefMethodCallDeepIndent:     false,
    prefMethodCallIndent:         1,
    prefParenthesisDeepIndent:    false,
    prefParenthesisIndent:        prefContinuationIndent,
    prefMethodBodyIndent:         1,
    prefTypeIndent:               1,
    prefIndentBracesForArrays:    false,
    prefIndentBracesForMethods:   false,
    prefIndentBracesForTypes:     false,
    prefHasGenerics:              true,
    prefTabChar:                  useSpaces ? SPACE : TAB,
  };
}

// ── JavaIndenter ──────────────────────────────────────────────────────────

export class JavaIndenter {
  private fDocument: SimpleDocument;
  private fIndent: number = 0;
  private fAlign: number  = NOT_FOUND;
  private fPosition: number = 0;
  private fPreviousPos: number = 0;
  private fToken: number = 0;
  private fTokenPos: number = 0;
  private fScanner: JavaHeuristicScanner;
  private fPrefs: CorePrefs;

  constructor(document: SimpleDocument, scanner: JavaHeuristicScanner, tabSize = 4, useSpaces = true) {
    this.fDocument = document;
    this.fScanner  = scanner;
    this.fPrefs    = makePrefs(tabSize, useSpaces);
  }

  // ── Public API ────────────────────────────────────────────────────────────

  getReferenceIndentation(offset: number): StringBuffer | null {
    const unit = this.findReferencePosition(offset, this.peekChar(offset));
    if (unit === NOT_FOUND) return null;
    return this.getLeadingWhitespace(unit);
  }

  computeIndentation(offset: number, assumeOpeningBrace = false): StringBuffer | null {
    const reference = assumeOpeningBrace
      ? (() => {
          const unit = this.findReferencePosition(offset, Sym.TokenLBRACE);
          if (unit === NOT_FOUND) return null;
          return this.getLeadingWhitespace(unit);
        })()
      : this.getReferenceIndentation(offset);

    if (this.fAlign !== NOT_FOUND) {
      try {
        const line = this.fDocument.getLineInformationOfOffset(this.fAlign);
        return this.createIndent(line.getOffset(), this.fAlign, false);
      } catch { return null; }
    }

    if (reference === null) return null;
    return this.createReusingIndent(reference, this.fIndent);
  }

  /** Returns the reference position for the given offset (uses next char as hint). */
  findReferencePosition(offset: number): number;
  /** Returns the reference position using the provided nextToken hint. */
  findReferencePosition(offset: number, nextToken: number): number;
  /** Full form. */
  findReferencePosition(offset: number, danglingElse: boolean, matchBrace: boolean, matchParen: boolean, matchCase: boolean, throwsClause?: boolean): number;
  findReferencePosition(offset: number, ...args: (number | boolean)[]): number {
    if (args.length === 0) {
      return this._findRefPos(offset, this.peekChar(offset));
    }
    if (args.length === 1 && typeof args[0] === 'number') {
      return this._findRefPos(offset, args[0] as number);
    }
    // full boolean form
    const [danglingElse, matchBrace, matchParen, matchCase, throwsClause] = args as boolean[];
    return this._findRefPosFull(offset, danglingElse ?? false, matchBrace ?? false, matchParen ?? false, matchCase ?? false, throwsClause ?? false);
  }

  // ── findReferencePosition implementation ──────────────────────────────────

  private _findRefPos(offset: number, nextToken: number): number {
    let danglingElse = false;
    let unindent = false;
    let indent = false;
    let matchBrace = false;
    let matchParen = false;
    let matchCase  = false;
    let throwsClause = false;

    const doc = this.fDocument;
    if (offset < doc.getLength()) {
      try {
        const line     = doc.getLineInformationOfOffset(offset);
        const lineOffset = line.getOffset();
        const prevPos  = Math.max(offset - 1, 0);
        const isFirstTokenOnLine = doc.get(lineOffset, prevPos + 1 - lineOffset).trim().length === 0;

        switch (nextToken) {
          case Sym.TokenELSE:
            danglingElse = true;
            break;
          case Sym.TokenDEFAULT: {
            this.fScanner.nextToken(offset, lineOffset + line.getLength());
            const next = this.fScanner.nextToken(this.fScanner.getPosition(), UNBOUND);
            if (next !== Sym.TokenCOLON) break;
            // fall through
          }
          // eslint-disable-next-line no-fallthrough
          case Sym.TokenCASE:
            if (isFirstTokenOnLine) matchCase = true;
            break;
          case Sym.TokenLBRACE: {
            const prevToken = this.fScanner.previousToken(prevPos, UNBOUND);
            const bracelessBlockStart = this.fScanner.isBracelessBlockStart(prevPos, UNBOUND);
            if (bracelessBlockStart && !this.fPrefs.prefIndentBracesForBlocks)
              unindent = true;
            else if ((prevToken === Sym.TokenCOLON || prevToken === Sym.TokenEQUAL) && !this.fPrefs.prefIndentBracesForArrays)
              unindent = true;
            else if (!bracelessBlockStart && this.fPrefs.prefIndentBracesForMethods)
              indent = true;
            break;
          }
          case Sym.TokenRBRACE:
            if (isFirstTokenOnLine) matchBrace = true;
            break;
          case Sym.TokenRPAREN:
            if (isFirstTokenOnLine) matchParen = true;
            break;
          case Sym.TokenTHROWS:
            throwsClause = true;
            break;
          // TokenPLUS (string continuation) – simplified: treat as normal
        }
      } catch { /* BadLocation */ }
    } else {
      danglingElse = false;
    }

    const ref = this._findRefPosFull(offset, danglingElse, matchBrace, matchParen, matchCase, throwsClause);
    if (unindent) this.fIndent--;
    if (indent)   this.fIndent++;
    return ref;
  }

  private _findRefPosFull(
    offset: number,
    danglingElse: boolean,
    matchBrace: boolean,
    matchParen: boolean,
    matchCase: boolean,
    throwsClause: boolean,
  ): number {
    this.fIndent = 0;
    this.fAlign  = NOT_FOUND;
    this.fPosition = offset;

    // ── matchBrace ──────────────────────────────────────────────────────────
    if (matchBrace) {
      if (this.skipScope(Sym.TokenLBRACE, Sym.TokenRBRACE)) {
        try {
          const lineOffset = this.fDocument.getLineInformationOfOffset(this.fTokenPos).getOffset();
          if (lineOffset <= this.fPosition &&
              this.fDocument.get(lineOffset, this.fPosition - lineOffset).trim().length === 0)
            return this.fPosition;
        } catch { /* concurrent */ }
        const pos = this.skipToStatementStart(true, true);
        this.fIndent = 0;
        return pos;
      } else {
        const pos = this._findRefPosFull(offset, danglingElse, false, matchParen, matchCase, throwsClause);
        this.fIndent--;
        return pos;
      }
    }

    // ── matchParen ──────────────────────────────────────────────────────────
    if (matchParen) {
      if (this.skipScope(Sym.TokenLPAREN, Sym.TokenRPAREN)) {
        this.fIndent = this.fPrefs.prefContinuationIndent;
        return this.fPosition;
      } else {
        const pos = this._findRefPosFull(offset, danglingElse, matchBrace, false, matchCase, throwsClause);
        this.fIndent--;
        return pos;
      }
    }

    // ── matchCase ───────────────────────────────────────────────────────────
    if (matchCase) {
      return this.matchCaseAlignment();
    }

    // ── looksLikeMethodDeclLBrace optimization ─────────────────────────────
    const storedPos = this.fPosition;
    if (this.peekChar(offset) === Sym.TokenLBRACE && this.looksLikeMethodDeclLBrace(offset)) {
      return this.skipToStatementStart(danglingElse, false);
    }
    this.fPosition = storedPos;

    // ── main token dispatch ─────────────────────────────────────────────────
    this.nextToken();
    switch (this.fToken) {
      case Sym.TokenGREATERTHAN:
      case Sym.TokenRBRACE: {
        let pos = this.fPosition;
        if (!this.skipScope()) this.fPosition = pos;
        return this.skipToStatementStart(danglingElse, false);
      }

      case Sym.TokenSEMICOLON: {
        let pos = this.fPosition;
        if (this.isSemicolonPartOfForStatement()) {
          this.fIndent = this.fPrefs.prefContinuationIndent;
          return this.fPosition;
        }
        this.fPosition = pos;
        if (this.isTryWithResources()) {
          this.fIndent = this.fPrefs.prefContinuationIndent;
          return this.fPosition;
        }
        this.fPosition = pos;
        if (this.isSemicolonPartOfEnumBodyDeclaration()) {
          this.fIndent = this.getBlockIndent(false, true);
          return this.fPosition;
        }
        this.fPosition = pos;
        return this.skipToStatementStart(danglingElse, false);
      }

      case Sym.TokenLPAREN:
      case Sym.TokenLBRACE:
      case Sym.TokenLBRACKET:
        return this.handleScopeIntroduction(offset + 1);

      case Sym.TokenEOF:
        return NOT_FOUND;

      case Sym.TokenEQUAL:
        return this.handleEqual();

      case Sym.TokenCOLON:
        this.fIndent = this.fPrefs.prefCaseBlockIndent;
        return this.fPosition;

      case Sym.TokenQUESTIONMARK:
        if (this.fPrefs.prefTernaryDeepAlign) {
          this.setFirstElementAlignment(this.fPosition, offset + 1);
          return this.fPosition;
        } else {
          this.fIndent = this.fPrefs.prefTernaryIndent;
          return this.fPosition;
        }

      case Sym.TokenDO:
      case Sym.TokenWHILE:
      case Sym.TokenELSE:
        this.fIndent = this.fPrefs.prefSimpleIndent;
        return this.fPosition;

      case Sym.TokenTRY:
        return this.skipToStatementStart(danglingElse, false);

      case Sym.TokenRBRACKET:
      case Sym.TokenRETURN:
        this.fIndent = this.fPrefs.prefContinuationIndent;
        return this.fPosition;

      case Sym.TokenRPAREN: {
        if (throwsClause) {
          this.fIndent = this.fPrefs.prefContinuationIndent;
          return this.fPosition;
        }
        const rParen = this.fPosition;
        const tokenPos = this.fTokenPos;
        if (this.skipScope(Sym.TokenLPAREN, Sym.TokenRPAREN)) {
          const scope = this.fPosition;
          this.nextToken();
          if (this.fToken === Sym.TokenIF || this.fToken === Sym.TokenWHILE || this.fToken === Sym.TokenFOR) {
            this.fIndent = this.fPrefs.prefSimpleIndent;
            return this.fPosition;
          }
          this.fPosition = scope;
          if (this.fToken === Sym.TokenCATCH) return this.skipToStatementStart(danglingElse, false);
          this.fPosition = scope;
          if (this.looksLikeAnonymousTypeDecl(rParen)) return this.skipToStatementStart(danglingElse, false);
          this.fPosition = scope;
          if (this.looksLikeAnnotation()) return this.skipToStatementStart(danglingElse, false);
          this.fPosition = scope;
          if (this.looksLikeStringContinuation()) return this.fPosition;
        }
        this.fPosition = offset;
        this.fTokenPos  = tokenPos;
        return this.skipToPreviousListItemOrListStart();
      }

      case Sym.TokenPLUS:
        // string continuation – treat as normal list continuation
        this.fPosition = offset;
        return this.skipToPreviousListItemOrListStart();

      case Sym.TokenCOMMA:
      default:
        return this.skipToPreviousListItemOrListStart();
    }
  }

  // ── Internal helpers (direct ports from JavaIndenter.java) ────────────────

  private peekChar(offset: number): number {
    const doc = this.fDocument;
    if (offset < doc.getLength()) {
      try {
        const line = doc.getLineInformationOfOffset(offset);
        const next = this.fScanner.nextToken(offset, line.getOffset() + line.getLength());
        return next;
      } catch { /* ignore */ }
    }
    return Sym.TokenEOF;
  }

  private getLeadingWhitespace(offset: number): StringBuffer {
    const buf = new StringBuffer();
    try {
      const line      = this.fDocument.getLineInformationOfOffset(offset);
      const lineOffset = line.getOffset();
      const nonWS    = this.fScanner.findNonWhitespaceForwardInAnyPartition(lineOffset, lineOffset + line.getLength());
      const end      = nonWS === NOT_FOUND ? lineOffset + line.getLength() : nonWS;
      buf.append(this.fDocument.get(lineOffset, end - lineOffset));
    } catch { /* ignore */ }
    return buf;
  }

  private computeVisualLength(indent: { length(): number; charAt(i: number): string }): number {
    const tabSize = this.fPrefs.prefTabSize;
    let length = 0;
    for (let i = 0; i < indent.length(); i++) {
      const ch = indent.charAt(i);
      if (ch === '\t') {
        if (tabSize > 0) length += tabSize - length % tabSize;
      } else {
        length++;
      }
    }
    return length;
  }

  private stripExceedingChars(reference: StringBuffer, indentLength: number): StringBuffer {
    const tabSize = this.fPrefs.prefTabSize;
    let measured = 0;
    const chars = reference.length();
    let i = 0;
    for (; measured < indentLength && i < chars; i++) {
      const ch = reference.charAt(i);
      if (ch === '\t') {
        if (tabSize > 0) { const r = measured % tabSize; measured += tabSize - r; }
      } else { measured++; }
    }
    const deleteFrom = measured > indentLength ? i - 1 : i;
    return reference.delete(deleteFrom, chars);
  }

  private createIndent(start: number, indent: number, convertSpaceRunsToTabs: boolean): StringBuffer {
    const convertTabs = this.fPrefs.prefUseTabs && convertSpaceRunsToTabs;
    const tabLen = this.fPrefs.prefTabSize;
    const ret = new StringBuffer();
    try {
      let spaces = 0;
      let s = start;
      while (s < indent) {
        const ch = this.fDocument.getChar(s);
        if (ch === '\t') {
          ret.append('\t');
          spaces = 0;
        } else if (convertTabs) {
          spaces++;
          if (spaces === tabLen) { ret.append('\t'); spaces = 0; }
        } else {
          ret.append(' ');
        }
        s++;
      }
      while (spaces-- > 0) ret.append(' ');
    } catch { /* ignore */ }
    return ret;
  }

  private createReusingIndent(buffer: StringBuffer, additional: number): StringBuffer {
    const refLength  = this.computeVisualLength(buffer);
    const addLength  = this.fPrefs.prefIndentationSize * additional;
    const totalLength = Math.max(0, refLength + addLength);

    const minLength     = Math.min(totalLength, refLength);
    const tabSize       = this.fPrefs.prefTabSize;
    const maxCopyLength = tabSize > 0 ? minLength - minLength % tabSize : minLength;
    this.stripExceedingChars(buffer, maxCopyLength);

    const missing = totalLength - maxCopyLength;
    let tabs: number, spaces: number;
    if (this.fPrefs.prefTabChar === SPACE) {
      tabs = 0; spaces = missing;
    } else {
      tabs   = tabSize > 0 ? Math.floor(missing / tabSize) : 0;
      spaces = tabSize > 0 ? missing % tabSize              : missing;
    }
    for (let i = 0; i < tabs;   i++) buffer.append('\t');
    for (let i = 0; i < spaces; i++) buffer.append(' ');
    return buffer;
  }

  // ── nextToken (backward) ──────────────────────────────────────────────────

  private nextToken(): void { this._nextToken(this.fPosition); }

  private _nextToken(start: number): void {
    this.fToken       = this.fScanner.previousToken(start - 1, UNBOUND);
    this.fPreviousPos = start;
    this.fPosition    = this.fScanner.getPosition() + 1;
    this.fTokenPos    = this.fPosition;
  }

  private lineOfToken(): number {
    try { return this.fDocument.getLineOfOffset(this.fTokenPos); }
    catch { return -1; }
  }

  // ── skipToStatementStart ──────────────────────────────────────────────────

  private skipToStatementStart(danglingElse: boolean, isInBlock: boolean): number {
    const NOTHING = 0, READ_PARENS = 1, READ_IDENT = 2;
    let mayBeMethodBody = NOTHING;
    let isTypeBody = false;

    while (true) {
      this.nextToken();

      if (isInBlock) {
        switch (this.fToken) {
          case Sym.TokenIF: case Sym.TokenELSE: case Sym.TokenCATCH:
          case Sym.TokenDO: case Sym.TokenWHILE: case Sym.TokenFINALLY:
          case Sym.TokenFOR: case Sym.TokenTRY:
            return this.fPosition;
          case Sym.TokenSTATIC:
            mayBeMethodBody = READ_IDENT;
            break;
          case Sym.TokenSYNCHRONIZED:
            if (mayBeMethodBody !== READ_IDENT) return this.fPosition;
            break;
          case Sym.TokenCLASS: case Sym.TokenINTERFACE: case Sym.TokenENUM:
            isTypeBody = true;
            break;
          case Sym.TokenSWITCH:
            this.fIndent = this.fPrefs.prefCaseIndent;
            return this.fPosition;
        }
      }

      switch (this.fToken) {
        case Sym.TokenLPAREN: case Sym.TokenLBRACE: case Sym.TokenLBRACKET:
        case Sym.TokenSEMICOLON: case Sym.TokenEOF:
          if (isInBlock) this.fIndent = this.getBlockIndent(mayBeMethodBody === READ_IDENT, isTypeBody);
          return this.fPreviousPos;

        case Sym.TokenCOLON: {
          const pos  = this.fPreviousPos;
          const pos2 = this.fPosition;
          if (!this.isConditional()) return pos;
          this.fPosition = pos2;
          break;
        }

        case Sym.TokenRBRACE: {
          const pos = this.fPreviousPos;
          if (this.skipScope() && this.looksLikeArrayInitializerIntro()) continue;
          if (isInBlock) this.fIndent = this.getBlockIndent(mayBeMethodBody === READ_IDENT, isTypeBody);
          return pos;
        }

        case Sym.TokenRPAREN:
          if (isInBlock) mayBeMethodBody = READ_PARENS;
          // fall through
        // eslint-disable-next-line no-fallthrough
        case Sym.TokenRBRACKET: case Sym.TokenGREATERTHAN: {
          const pos = this.fPreviousPos;
          if (this.skipScope()) break;
          else return pos;
        }

        case Sym.TokenIF:
          if (danglingElse) return this.fPosition;
          break;

        case Sym.TokenELSE: {
          const pos = this.fPosition;
          if (this.skipNextIF()) break;
          else return pos;
        }

        case Sym.TokenCATCH: case Sym.TokenFINALLY: {
          const pos = this.fPosition;
          if (this.skipNextTRY()) break;
          else return pos;
        }

        case Sym.TokenDO:
          return this.fPosition;

        case Sym.TokenWHILE: {
          const pos = this.fPosition;
          if (this.hasMatchingDo()) break;
          else { this.fPosition = pos; break; }
        }

        case Sym.TokenIDENT:
          if (mayBeMethodBody === READ_PARENS) mayBeMethodBody = READ_IDENT;
          break;

        default: break;
      }
    }
  }

  private getBlockIndent(isMethodBody: boolean, isTypeBody: boolean): number {
    if (isTypeBody)    return this.fPrefs.prefTypeIndent   + (this.fPrefs.prefIndentBracesForTypes   ? 1 : 0);
    if (isMethodBody)  return this.fPrefs.prefMethodBodyIndent + (this.fPrefs.prefIndentBracesForMethods ? 1 : 0);
    return this.fIndent;
  }

  private isConditional(): boolean {
    while (true) {
      this.nextToken();
      switch (this.fToken) {
        case Sym.TokenIDENT: case Sym.TokenOTHER: continue;
        case Sym.TokenCASE: case Sym.TokenDEFAULT: return false;
        default: return true;
      }
    }
  }

  private matchCaseAlignment(): number {
    while (true) {
      this.nextToken();
      switch (this.fToken) {
        case Sym.TokenLPAREN: case Sym.TokenLBRACKET: case Sym.TokenEOF:
          return this.fPosition;
        case Sym.TokenLBRACE:
          this.fIndent = this.fPrefs.prefCaseIndent;
          return this.fPosition;
        case Sym.TokenCASE: case Sym.TokenDEFAULT:
          this.fIndent = 0;
          return this.fPosition;
        case Sym.TokenRPAREN: case Sym.TokenRBRACKET:
        case Sym.TokenRBRACE: case Sym.TokenGREATERTHAN:
          this.skipScope();
          break;
        default: continue;
      }
    }
  }

  private skipToPreviousListItemOrListStart(): number {
    const startLine     = this.lineOfToken();
    const startPosition = this.fPosition;

    while (true) {
      this.nextToken();

      if (this.lineOfToken() < startLine) {
        try {
          const lineOffset = this.fDocument.getLineOffset(startLine);
          const bound      = Math.min(this.fDocument.getLength(), startPosition + 1);
          this.fAlign = this.fScanner.findNonWhitespaceForwardInAnyPartition(lineOffset, bound);
        } catch { /* ignore */ }
        return startPosition;
      }

      switch (this.fToken) {
        case Sym.TokenRPAREN: case Sym.TokenRBRACKET:
        case Sym.TokenRBRACE: case Sym.TokenGREATERTHAN:
          this.skipScope();
          // startLine / startPosition update after skipScope
          break;

        case Sym.TokenLPAREN: case Sym.TokenLBRACE: case Sym.TokenLBRACKET:
          return this.handleScopeIntroduction(startPosition + 1);

        case Sym.TokenSEMICOLON: {
          const savedPosition = this.fPosition;
          if (this.isSemicolonPartOfForStatement())
            this.fIndent = this.fPrefs.prefContinuationIndent;
          else
            this.fPosition = savedPosition;
          return this.fPosition;
        }

        case Sym.TokenQUESTIONMARK:
          if (this.fPrefs.prefTernaryDeepAlign) {
            this.setFirstElementAlignment(this.fPosition - 1, this.fPosition + 1);
            return this.fPosition;
          } else {
            this.fIndent = this.fPrefs.prefTernaryIndent;
            return this.fPosition;
          }

        case Sym.TokenRETURN:
          this.fIndent = this.fPrefs.prefContinuationIndent;
          return this.fPosition;

        case Sym.TokenEQUAL:
          return this.handleEqual();

        case Sym.TokenEOF:
          return 0;
      }
    }
  }

  private skipScope(): boolean;
  private skipScope(openToken: number, closeToken: number): boolean;
  private skipScope(openToken?: number, closeToken?: number): boolean {
    if (openToken === undefined) {
      switch (this.fToken) {
        case Sym.TokenRPAREN:   return this.skipScope(Sym.TokenLPAREN,   Sym.TokenRPAREN);
        case Sym.TokenRBRACKET: return this.skipScope(Sym.TokenLBRACKET, Sym.TokenRBRACKET);
        case Sym.TokenRBRACE:   return this.skipScope(Sym.TokenLBRACE,   Sym.TokenRBRACE);
        case Sym.TokenGREATERTHAN: {
          if (!this.fPrefs.prefHasGenerics) return false;
          const storedPosition = this.fPosition;
          const storedToken    = this.fToken;
          this.nextToken();
          switch (this.fToken) {
            case Sym.TokenLESSTHAN: return true;
            case Sym.TokenIDENT: {
              let isGenericStarter: boolean;
              try {
                const content = this.fDocument.get(this.fPosition, this.fPreviousPos - this.fPosition);
                isGenericStarter = !JavaHeuristicScanner.isGenericStarter(content);
              } catch { return false; }
              if (isGenericStarter) break;
              // fall through
            }
            // eslint-disable-next-line no-fallthrough
            case Sym.TokenQUESTIONMARK:
            case Sym.TokenGREATERTHAN:
              if (this.skipScope(Sym.TokenLESSTHAN, Sym.TokenGREATERTHAN)) return true;
          }
          this.fPosition = storedPosition;
          this.fToken    = storedToken;
          return false;
        }
        default: return false;
      }
    }

    let depth = 1;
    while (true) {
      this.nextToken();
      if (this.fToken === closeToken!)      depth++;
      else if (this.fToken === openToken!)  { depth--; if (depth === 0) return true; }
      else if (this.fToken === Sym.TokenEOF) return false;
    }
  }

  private handleScopeIntroduction(bound: number): number {
    switch (this.fToken) {
      case Sym.TokenLPAREN: {
        const pos = this.fPosition;
        if (this.looksLikeMethodDecl()) {
          if (this.fPrefs.prefMethodDeclDeepIndent) return this.setFirstElementAlignment(pos, bound);
          this.fIndent = this.fPrefs.prefMethodDeclIndent;
          return pos;
        }
        this.fPosition = pos;
        if (this.looksLikeMethodCall()) {
          if (this.fPrefs.prefMethodCallDeepIndent) return this.setFirstElementAlignment(pos, bound);
          this.fIndent = this.fPrefs.prefMethodCallIndent;
          return pos;
        }
        if (this.fPrefs.prefParenthesisDeepIndent) return this.setFirstElementAlignment(pos, bound);
        this.fIndent = this.fPrefs.prefParenthesisIndent;
        return pos;
      }

      case Sym.TokenLBRACE: {
        const pos = this.fPosition;
        if (this.looksLikeArrayInitializerIntro()) {
          if (this.fPrefs.prefArrayDeepIndent) return this.setFirstElementAlignment(pos, bound);
          this.fIndent = this.fPrefs.prefArrayIndent;
          return pos;
        } else {
          this.fIndent = this.fPrefs.prefBlockIndent;
        }
        if ((this.looksLikeArrayInitializerIntro() && !this.fPrefs.prefIndentBracesForArrays)
            || !this.fPrefs.prefIndentBracesForBlocks) {
          this.fPosition = pos;
          return this.skipToStatementStart(true, true);
        } else {
          return pos;
        }
      }

      case Sym.TokenLBRACKET: {
        const pos = this.fPosition;
        if (this.fPrefs.prefArrayDimensionsDeepIndent) return this.setFirstElementAlignment(pos, bound);
        this.fIndent = this.fPrefs.prefBracketIndent;
        return pos;
      }

      default: return -1;
    }
  }

  private setFirstElementAlignment(scopeIntroducerOffset: number, bound: number): number {
    const firstPossible = scopeIntroducerOffset + 1;
    this.fAlign = this.fScanner.findNonWhitespaceForwardInAnyPartition(firstPossible, bound);
    if (this.fAlign === NOT_FOUND) this.fAlign = firstPossible;
    return this.fAlign;
  }

  private handleEqual(): number {
    try {
      const line  = this.fDocument.getLineInformationOfOffset(this.fPosition);
      const nonWS = this.fScanner.findNonWhitespaceBackward(line.getOffset(), UNBOUND);
      if (nonWS !== NOT_FOUND) {
        const tokenAtPreviousLine = this.fScanner.nextToken(nonWS, nonWS + 1);
        if (tokenAtPreviousLine !== Sym.TokenSEMICOLON
            && tokenAtPreviousLine !== Sym.TokenRBRACE
            && tokenAtPreviousLine !== Sym.TokenLBRACE
            && tokenAtPreviousLine !== Sym.TokenEOF)
          return this.fPosition;
      }
    } catch { return this.fPosition; }
    this.fIndent = this.fPrefs.prefContinuationIndent;
    return this.fPosition;
  }

  private isSemicolonPartOfForStatement(): boolean {
    let semiColonCount = 1;
    while (true) {
      this.nextToken();
      switch (this.fToken) {
        case Sym.TokenFOR: return true;
        case Sym.TokenLBRACE: case Sym.TokenCOLON: case Sym.TokenEOF: return false;
        case Sym.TokenSEMICOLON:
          semiColonCount++;
          if (semiColonCount > 2) return false;
          break;
      }
    }
  }

  private isTryWithResources(): boolean {
    while (true) {
      this.nextToken();
      switch (this.fToken) {
        case Sym.TokenTRY: return true;
        case Sym.TokenLBRACE: case Sym.TokenEOF: return false;
      }
    }
  }

  private isSemicolonPartOfEnumBodyDeclaration(): boolean {
    while (true) {
      this.nextToken();
      switch (this.fToken) {
        case Sym.TokenLBRACE: return this.looksLikeEnumDeclaration();
        case Sym.TokenIDENT: case Sym.TokenCOMMA: break;
        case Sym.TokenRPAREN: case Sym.TokenRBRACKET:
        case Sym.TokenRBRACE: case Sym.TokenGREATERTHAN:
          this.skipScope(); break;
        case Sym.TokenEOF: default: return false;
      }
    }
  }

  private looksLikeEnumDeclaration(): boolean {
    while (true) {
      this.nextToken();
      switch (this.fToken) {
        case Sym.TokenENUM: return true;
        case Sym.TokenIDENT: case Sym.TokenCOMMA: case Sym.TokenAT: break;
        case Sym.TokenOTHER:
          try { if (this.fDocument.getChar(this.fPosition) !== '.') return false; }
          catch { return false; }
          break;
        case Sym.TokenRPAREN: case Sym.TokenRBRACKET:
        case Sym.TokenRBRACE: case Sym.TokenGREATERTHAN:
          this.skipScope(); break;
        case Sym.TokenEOF: default: return false;
      }
    }
  }

  private looksLikeArrayInitializerIntro(): boolean {
    this.nextToken();
    if (this.fToken === Sym.TokenEQUAL) return true;
    if (!this.skipScope(Sym.TokenLBRACKET, Sym.TokenRBRACKET)) return false;
    this.nextToken();
    if (this.fToken === Sym.TokenIDENT) {
      this.nextToken();
      while (this.fToken === Sym.TokenOTHER) {
        this.nextToken();
        if (this.fToken !== Sym.TokenIDENT) return false;
        this.nextToken();
      }
      return this.fToken === Sym.TokenNEW;
    }
    return false;
  }

  private skipNextIF(): boolean {
    while (true) {
      this.nextToken();
      switch (this.fToken) {
        case Sym.TokenRPAREN: case Sym.TokenRBRACKET:
        case Sym.TokenRBRACE: case Sym.TokenGREATERTHAN:
          this.skipScope(); break;
        case Sym.TokenIF: return true;
        case Sym.TokenELSE: this.skipNextIF(); break;
        case Sym.TokenLPAREN: case Sym.TokenLBRACE:
        case Sym.TokenLBRACKET: case Sym.TokenEOF: return false;
      }
    }
  }

  private skipNextTRY(): boolean {
    while (true) {
      this.nextToken();
      switch (this.fToken) {
        case Sym.TokenRPAREN: case Sym.TokenRBRACKET:
        case Sym.TokenRBRACE: case Sym.TokenGREATERTHAN:
          this.skipScope(); break;
        case Sym.TokenTRY: return true;
        case Sym.TokenLPAREN: case Sym.TokenLBRACE:
        case Sym.TokenLBRACKET: case Sym.TokenEOF: return false;
      }
    }
  }

  private hasMatchingDo(): boolean {
    this.nextToken();
    switch (this.fToken) {
      case Sym.TokenRBRACE:
        this.skipScope();
        // fall through
      // eslint-disable-next-line no-fallthrough
      case Sym.TokenSEMICOLON:
        this.skipToStatementStart(false, false);
        return this.fToken === Sym.TokenDO;
    }
    return false;
  }

  private skipBrackets(): boolean {
    if (this.fToken === Sym.TokenRBRACKET) {
      this.nextToken();
      if (this.fToken === Sym.TokenLBRACKET) return true;
    }
    return false;
  }

  private looksLikeMethodDeclLBrace(offset: number): boolean {
    this.nextToken();
    while (true) {
      switch (this.fToken) {
        case Sym.TokenTHROWS: case Sym.TokenIDENT: case Sym.TokenCOMMA:
        case Sym.TokenAT: case Sym.TokenLBRACKET: case Sym.TokenRBRACKET:
          break;
        case Sym.TokenOTHER:
          try { if (this.fDocument.getChar(this.fPosition) !== '.') return false; }
          catch { return false; }
          break;
        case Sym.TokenRPAREN: {
          this.skipScope();
          const storedPos = this.fPosition;
          if (this.looksLikeMethodDecl()) return true;
          this.fPosition = storedPos;
          break;
        }
        case Sym.TokenEOF: default: return false;
      }
      this.nextToken();
    }
  }

  private looksLikeMethodDecl(): boolean {
    this.nextToken();
    if (this.fToken === Sym.TokenIDENT) {
      do { this.nextToken(); } while (this.skipBrackets());
      if (this.fToken === Sym.TokenGREATERTHAN) {
        if (this.skipScope(Sym.TokenLESSTHAN, Sym.TokenGREATERTHAN)) this.nextToken();
        else return false;
      }
      return this.fToken === Sym.TokenIDENT;
    }
    return false;
  }

  private looksLikeMethodCall(): boolean {
    this.nextToken();
    return this.fToken === Sym.TokenIDENT;
  }

  private looksLikeAnnotation(): boolean {
    this.nextToken();
    if (this.fToken === Sym.TokenIDENT) {
      this.nextToken();
      while (this.fToken === Sym.TokenOTHER) {
        this.nextToken();
        if (this.fToken !== Sym.TokenIDENT) return false;
        this.nextToken();
      }
      return this.fToken === Sym.TokenAT;
    }
    return false;
  }

  private looksLikeAnonymousTypeDecl(rParen: number): boolean {
    try {
      const nonWsFwd = this.fScanner.findNonWhitespaceForwardInAnyPartition(rParen + 1, UNBOUND);
      if (nonWsFwd === NOT_FOUND || this.fDocument.getChar(nonWsFwd) !== '{') return false;
    } catch { return false; }
    this.nextToken();
    if (this.fToken === Sym.TokenGREATERTHAN) {
      if (this.skipScope(Sym.TokenLESSTHAN, Sym.TokenGREATERTHAN)) this.nextToken();
      else return false;
    }
    if (this.fToken === Sym.TokenIDENT) {
      this.nextToken();
      while (this.fToken === Sym.TokenOTHER) {
        this.nextToken();
        if (this.fToken !== Sym.TokenIDENT) return false;
        this.nextToken();
      }
      return this.fToken === Sym.TokenNEW;
    }
    return false;
  }

  private looksLikeStringContinuation(): boolean {
    this.nextToken();
    if (this.fToken === Sym.TokenIDENT) {
      this.nextToken();
      if (this.fToken === Sym.TokenGREATERTHAN) {
        this.skipScope(Sym.TokenLESSTHAN, Sym.TokenGREATERTHAN);
        this.nextToken();
      }
      while (this.fToken === Sym.TokenOTHER) {
        this.nextToken();
        if (this.fToken !== Sym.TokenIDENT) return false;
        this.nextToken();
      }
      if (this.fToken === Sym.TokenRPAREN) {
        this.skipScope(Sym.TokenLPAREN, Sym.TokenRPAREN);
        this.nextToken();
      }
      return this.fToken === Sym.TokenPLUS;
    }
    return false;
  }
}
