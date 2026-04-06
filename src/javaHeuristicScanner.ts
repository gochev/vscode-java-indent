/**
 * Faithful TypeScript port of Eclipse JDT's JavaHeuristicScanner.java
 * (eclipse-jdt/eclipse.jdt.ui @ fe10342)
 *
 * Adaptations from Java:
 *  - BadLocationException → methods return NOT_FOUND or throw; handled inline
 *  - IDocument → SimpleDocument (our wrapper)
 *  - Inner StopCondition classes → plain objects / lambdas
 *  - Partition constants: we use SimpleDocument.isDefaultPartition()
 */

import { SimpleDocument } from './simpleDocument';
import * as Sym from './symbols';

export const NOT_FOUND = -1;
export const UNBOUND   = -2;

// ── Stop conditions (mirrors the inner classes) ────────────────────────────

interface StopCondition {
  stop(ch: string, position: number, forward: boolean): boolean;
  nextPosition(position: number, forward: boolean): number;
}

function defaultNextPosition(position: number, forward: boolean): number {
  return forward ? position + 1 : position - 1;
}

/** Stops on any non-whitespace character (any partition). */
const fNonWS: StopCondition = {
  stop: (ch) => !/\s/.test(ch),
  nextPosition: defaultNextPosition,
};

/** Creates a stop condition that stops on non-whitespace in the default partition. */
function makeNonWSDefaultPart(doc: SimpleDocument): StopCondition {
  return {
    stop: (ch, pos) => !/\s/.test(ch) && doc.isDefaultPartition(pos),
    nextPosition(pos, forward) {
      if (doc.isDefaultPartition(pos)) return defaultNextPosition(pos, forward);
      const part = doc.getPartition(pos);
      if (forward) {
        const end = part.getOffset() + part.getLength();
        if (pos < end) return end;
      } else {
        const offset = part.getOffset();
        if (pos > offset) return offset - 1;
      }
      return defaultNextPosition(pos, forward);
    },
  };
}

/** Stops on non-java-identifier-part in the default partition. */
function makeNonIdentDefaultPart(doc: SimpleDocument): StopCondition {
  return {
    stop: (ch, pos) => (!isJavaIdentifierPart(ch) || !doc.isDefaultPartition(pos)),
    nextPosition(pos, forward) {
      if (doc.isDefaultPartition(pos)) return defaultNextPosition(pos, forward);
      const part = doc.getPartition(pos);
      if (forward) {
        const end = part.getOffset() + part.getLength();
        if (pos < end) return end;
      } else {
        const offset = part.getOffset();
        if (pos > offset) return offset - 1;
      }
      return defaultNextPosition(pos, forward);
    },
  };
}

/** Stops on one of the given characters in the default partition. */
function makeCharacterMatch(doc: SimpleDocument, chars: string[]): StopCondition {
  const sorted = [...chars].sort();
  return {
    stop: (ch, pos) => sorted.includes(ch) && doc.isDefaultPartition(pos),
    nextPosition(pos, forward) {
      if (doc.isDefaultPartition(pos)) return defaultNextPosition(pos, forward);
      const part = doc.getPartition(pos);
      if (forward) {
        const end = part.getOffset() + part.getLength();
        if (pos < end) return end;
      } else {
        const offset = part.getOffset();
        if (pos > offset) return offset - 1;
      }
      return defaultNextPosition(pos, forward);
    },
  };
}

function isJavaIdentifierPart(ch: string): boolean {
  return /[\w$]/.test(ch);
}

// ── Main scanner class ─────────────────────────────────────────────────────

export class JavaHeuristicScanner {
  private fDocument: SimpleDocument;
  private fChar: string = '';
  private fPos: number  = 0;

  constructor(document: SimpleDocument) {
    this.fDocument = document;
  }

  getPosition(): number { return this.fPos; }

  // ── nextToken (forward) ──────────────────────────────────────────────────

  nextToken(start: number, bound: number): number {
    const doc = this.fDocument;
    const cond = makeNonWSDefaultPart(doc);
    const pos = this.scanForward(start, bound, cond);
    if (pos === NOT_FOUND) return Sym.TokenEOF;

    this.fPos++;

    switch (this.fChar) {
      case '{': return Sym.TokenLBRACE;
      case '}': return Sym.TokenRBRACE;
      case '[': return Sym.TokenLBRACKET;
      case ']': return Sym.TokenRBRACKET;
      case '(': return Sym.TokenLPAREN;
      case ')': return Sym.TokenRPAREN;
      case ';': return Sym.TokenSEMICOLON;
      case ':': return Sym.TokenCOLON;
      case ',': return Sym.TokenCOMMA;
      case '?': return Sym.TokenQUESTIONMARK;
      case '=': return Sym.TokenEQUAL;
      case '<': return Sym.TokenLESSTHAN;
      case '>': return Sym.TokenGREATERTHAN;
      case '+': return Sym.TokenPLUS;
      case '@': return Sym.TokenAT;
    }

    if (isJavaIdentifierPart(this.fChar)) {
      const from = pos;
      const identEnd = this.scanForward(pos + 1, bound, makeNonIdentDefaultPart(doc));
      const to = identEnd === NOT_FOUND
        ? (bound === UNBOUND ? doc.getLength() : bound)
        : identEnd;
      try {
        const word = doc.get(from, to - from);
        return this.getKeywordToken(word);
      } catch { return Sym.TokenEOF; }
    }

    return Sym.TokenOTHER;
  }

  // ── previousToken (backward) ─────────────────────────────────────────────

  previousToken(start: number, bound: number): number {
    const doc = this.fDocument;
    const cond = makeNonWSDefaultPart(doc);
    const pos = this.scanBackward(start, bound, cond);
    if (pos === NOT_FOUND) return Sym.TokenEOF;

    this.fPos--;

    switch (this.fChar) {
      case '{': return Sym.TokenLBRACE;
      case '}': return Sym.TokenRBRACE;
      case '[': return Sym.TokenLBRACKET;
      case ']': return Sym.TokenRBRACKET;
      case '(': return Sym.TokenLPAREN;
      case ')': return Sym.TokenRPAREN;
      case ';': return Sym.TokenSEMICOLON;
      case ':': return Sym.TokenCOLON;
      case ',': return Sym.TokenCOMMA;
      case '?': return Sym.TokenQUESTIONMARK;
      case '=': return Sym.TokenEQUAL;
      case '<': return Sym.TokenLESSTHAN;
      case '>': return Sym.TokenGREATERTHAN;
      case '+': return Sym.TokenPLUS;
      case '@': return Sym.TokenAT;
    }

    if (isJavaIdentifierPart(this.fChar)) {
      const to = pos + 1;
      const identStart = this.scanBackward(pos - 1, bound, makeNonIdentDefaultPart(doc));
      const from = identStart === NOT_FOUND
        ? (bound === UNBOUND ? 0 : bound + 1)
        : identStart + 1;
      try {
        const word = doc.get(from, to - from);
        return this.getKeywordToken(word);
      } catch { return Sym.TokenEOF; }
    }

    return Sym.TokenOTHER;
  }

  // ── Peer matching ────────────────────────────────────────────────────────

  findClosingPeer(start: number, openingPeer: string, closingPeer: string): number;
  findClosingPeer(start: number, bound: number, openingPeer: string, closingPeer: string): number;
  findClosingPeer(start: number, boundOrOpen: number | string, openingOrClose?: string, closingPeer?: string): number {
    let bound: number;
    let openingPeer: string;
    let closing: string;
    if (typeof boundOrOpen === 'string') {
      bound = UNBOUND;
      openingPeer = boundOrOpen;
      closing = openingOrClose!;
    } else {
      bound = boundOrOpen;
      openingPeer = openingOrClose!;
      closing = closingPeer!;
    }

    const doc = this.fDocument;
    const match = makeCharacterMatch(doc, [openingPeer, closing]);
    let depth = 1;
    let s = start - 1;
    try {
      while (true) {
        s = this.scanForward(s + 1, bound, match);
        if (s === NOT_FOUND) return NOT_FOUND;
        if (doc.getChar(s) === openingPeer) depth++;
        else depth--;
        if (depth === 0) return s;
      }
    } catch { return NOT_FOUND; }
  }

  findOpeningPeer(start: number, openingPeer: string, closingPeer: string): number;
  findOpeningPeer(start: number, bound: number, openingPeer: string, closingPeer: string): number;
  findOpeningPeer(start: number, boundOrOpen: number | string, openingOrClose?: string, closingPeer?: string): number {
    let bound: number;
    let openingPeer: string;
    let closing: string;
    if (typeof boundOrOpen === 'string') {
      bound = UNBOUND;
      openingPeer = boundOrOpen;
      closing = openingOrClose!;
    } else {
      bound = boundOrOpen;
      openingPeer = openingOrClose!;
      closing = closingPeer!;
    }

    const doc = this.fDocument;
    const match = makeCharacterMatch(doc, [openingPeer, closing]);
    let depth = 1;
    let s = start + 1;
    try {
      while (true) {
        s = this.scanBackward(s - 1, bound, match);
        if (s === NOT_FOUND) return NOT_FOUND;
        if (doc.getChar(s) === closing) depth++;
        else depth--;
        if (depth === 0) return s;
      }
    } catch { return NOT_FOUND; }
  }

  // ── Whitespace / forward-backward scans ──────────────────────────────────

  findNonWhitespaceForward(position: number, bound: number): number {
    return this.scanForward(position, bound, makeNonWSDefaultPart(this.fDocument));
  }

  findNonWhitespaceForwardInAnyPartition(position: number, bound: number): number {
    return this.scanForward(position, bound, fNonWS);
  }

  findNonWhitespaceBackward(position: number, bound: number): number {
    return this.scanBackward(position, bound, makeNonWSDefaultPart(this.fDocument));
  }

  findNonWhitespaceBackwardInAnyPartition(position: number, bound: number): number {
    return this.scanBackward(position, bound, fNonWS);
  }

  scanForward(start: number, bound: number, condition: StopCondition): number;
  scanForward(position: number, bound: number, ch: string): number;
  scanForward(start: number, bound: number, condOrCh: StopCondition | string): number {
    const doc = this.fDocument;
    const realBound = bound === UNBOUND ? doc.getLength() : bound;
    const cond: StopCondition = typeof condOrCh === 'string'
      ? makeCharacterMatch(doc, [condOrCh])
      : condOrCh;

    this.fPos = start;
    try {
      while (this.fPos < realBound) {
        this.fChar = doc.getChar(this.fPos);
        if (cond.stop(this.fChar, this.fPos, true)) return this.fPos;
        this.fPos = cond.nextPosition(this.fPos, true);
      }
    } catch { /* BadLocation */ }
    return NOT_FOUND;
  }

  scanBackward(start: number, bound: number, condition: StopCondition): number;
  scanBackward(position: number, bound: number, ch: string): number;
  scanBackward(start: number, bound: number, condOrCh: StopCondition | string): number {
    const doc = this.fDocument;
    const realBound = bound === UNBOUND ? -1 : bound;
    const cond: StopCondition = typeof condOrCh === 'string'
      ? makeCharacterMatch(doc, [condOrCh])
      : condOrCh;

    this.fPos = start;
    try {
      while (this.fPos > realBound) {
        this.fChar = doc.getChar(this.fPos);
        if (cond.stop(this.fChar, this.fPos, false)) return this.fPos;
        this.fPos = cond.nextPosition(this.fPos, false);
      }
    } catch { /* BadLocation */ }
    return NOT_FOUND;
  }

  // ── isBracelessBlockStart ────────────────────────────────────────────────

  isBracelessBlockStart(position: number, bound: number): boolean {
    if (position < 1) return false;
    switch (this.previousToken(position, bound)) {
      case Sym.TokenDO:
      case Sym.TokenELSE:
        return true;
      case Sym.TokenRPAREN: {
        const pos = this.findOpeningPeer(this.fPos, '(', ')');
        if (pos > 0) {
          switch (this.previousToken(pos - 1, bound)) {
            case Sym.TokenIF:
            case Sym.TokenFOR:
            case Sym.TokenWHILE:
              return true;
          }
        }
      }
    }
    return false;
  }

  // ── Generics helper ──────────────────────────────────────────────────────

  static isGenericStarter(identifier: string): boolean {
    if (identifier.length > 0 && /[A-Z]/.test(identifier[0]!)) {
      return !identifier.includes('_');
    }
    return false;
  }

  // ── Keyword token mapping (mirrors JavaHeuristicScanner.getToken) ─────────

  private getKeywordToken(s: string): number {
    switch (s) {
      case 'if':           return Sym.TokenIF;
      case 'do':           return Sym.TokenDO;
      case 'for':          return Sym.TokenFOR;
      case 'try':          return Sym.TokenTRY;
      case 'new':          return Sym.TokenNEW;
      case 'case':         return Sym.TokenCASE;
      case 'else':         return Sym.TokenELSE;
      case 'enum':         return Sym.TokenENUM;
      case 'goto':         return Sym.TokenGOTO;
      case 'break':        return Sym.TokenBREAK;
      case 'catch':        return Sym.TokenCATCH;
      case 'class':        return Sym.TokenCLASS;
      case 'while':        return Sym.TokenWHILE;
      case 'return':       return Sym.TokenRETURN;
      case 'static':       return Sym.TokenSTATIC;
      case 'switch':       return Sym.TokenSWITCH;
      case 'throws':       return Sym.TokenTHROWS;
      case 'default':      return Sym.TokenDEFAULT;
      case 'finally':      return Sym.TokenFINALLY;
      case 'interface':    return Sym.TokenINTERFACE;
      case 'synchronized': return Sym.TokenSYNCHRONIZED;
      default:             return Sym.TokenIDENT;
    }
  }
}
