/**
 * VS Code command handlers built on the ported Eclipse JDT logic.
 *
 * handleEnter  → port of JavaAutoIndentStrategy.smartIndentAfterNewLine
 * handleClosingBrace → port of JavaAutoIndentStrategy.smartIndentAfterClosingBracket
 *
 * The Eclipse methods operate on a mutable DocumentCommand (c.text, c.offset, c.length).
 * Here we translate that into VS Code editor edits.
 */

import * as vscode from 'vscode';
import { SimpleDocument } from './simpleDocument';
import { JavaHeuristicScanner, NOT_FOUND } from './javaHeuristicScanner';
import { JavaIndenter } from './javaIndenter';

// ── helpers ────────────────────────────────────────────────────────────────

function editorSettings(editor: vscode.TextEditor): { tabSize: number; useSpaces: boolean } {
  const tabSize  = typeof editor.options.tabSize === 'number' ? editor.options.tabSize : 4;
  const useSpaces = editor.options.insertSpaces === true;
  return { tabSize, useSpaces };
}

function eol(document: vscode.TextDocument): string {
  return document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
}

/** Eclipse: findEndOfWhiteSpace — scans forward from `offset` to `end` for first non-WS. */
function findEndOfWhiteSpace(doc: SimpleDocument, offset: number, end: number): number {
  let i = offset;
  try {
    while (i < end) {
      const ch = doc.getChar(i);
      if (ch !== ' ' && ch !== '\t') return i;
      i++;
    }
  } catch { /* ignore */ }
  return end;
}

/** Eclipse: getBracketCount — counts unmatched '{' in [startOffset, endOffset), skipping strings/comments. */
function getBracketCount(doc: SimpleDocument, startOffset: number, endOffset: number, ignoreCloseBrackets: boolean): number {
  let bracketCount = 0;
  let i = startOffset;
  try {
    while (i < endOffset) {
      const curr = doc.getChar(i);
      i++;
      switch (curr) {
        case '/':
          if (i < endOffset) {
            const next = doc.getChar(i);
            if (next === '*') {
              // block comment: advance to end
              i++;
              while (i < endOffset) {
                if (doc.getChar(i) === '*' && i + 1 < endOffset && doc.getChar(i + 1) === '/') {
                  i += 2; break;
                }
                i++;
              }
            } else if (next === '/') {
              i = endOffset; // line comment: done
            }
          }
          break;
        case '*':
          if (i < endOffset && doc.getChar(i) === '/') {
            bracketCount = 0; i++;
          }
          break;
        case '{':
          bracketCount++;
          ignoreCloseBrackets = false;
          break;
        case '}':
          if (!ignoreCloseBrackets) bracketCount--;
          break;
        case '"': case '\'': {
          const q = curr;
          while (i < endOffset) {
            const c2 = doc.getChar(i); i++;
            if (c2 === '\\') { i++; continue; }
            if (c2 === q) break;
          }
          break;
        }
      }
    }
  } catch { /* ignore */ }
  return bracketCount;
}

// ── Main handler ──────────────────────────────────────────────────────────

export class JavaAutoIndentHandler {

  // ── Enter ─────────────────────────────────────────────────────────────────

  /**
   * Port of JavaAutoIndentStrategy.smartIndentAfterNewLine.
   *
   * Eclipse mutates a DocumentCommand; here we produce the text to insert
   * after the newline and apply it via VS Code editor.edit().
   */
  handleEnter(editor: vscode.TextEditor): Thenable<void> {
    const { document, selection } = editor;
    const position = selection.active;
    const { tabSize, useSpaces } = editorSettings(editor);

    const src = document.getText();
    const offset = document.offsetAt(position);

    const d       = new SimpleDocument(src);
    const scanner = new JavaHeuristicScanner(d);
    const indenter = new JavaIndenter(d, scanner, tabSize, useSpaces);

    // Compute indentation (mirrors indenter.computeIndentation(c.offset))
    let indent = indenter.computeIndentation(offset);
    if (indent === null) indent = { toString: () => '' } as any;
    const indentStr = indent!.toString();

    const eolStr = eol(document);

    try {
      const lineInfo = d.getLineInformationOfOffset(offset);
      const lineEnd  = lineInfo.getOffset() + lineInfo.getLength();
      const lineStart = lineInfo.getOffset();

      // Eclipse: contentStart = findEndOfWhiteSpace(d, c.offset, lineEnd)
      const contentStart = findEndOfWhiteSpace(d, offset, lineEnd);

      // How much trailing whitespace to consume (c.length adjustment)
      const consumeLength = Math.max(contentStart - offset, 0);

      // Eclipse checks: getBracketCount > 0 && closeBrace && !isClosed
      // We check for the {|} brace-expansion case only (cursor between { and })
      const isBetweenBraces = (() => {
        let left = offset - 1;
        while (left >= 0 && (src[left] === ' ' || src[left] === '\t')) left--;
        let right = offset + consumeLength;
        while (right < src.length && (src[right] === ' ' || src[right] === '\t')) right++;
        return src[left] === '{' && src[right] === '}';
      })();

      if (isBetweenBraces) {
        // Eclipse: caretOffset = offset + buf.length; then append newline + refIndent + '}'
        // Determine reference indentation for the closing brace
        const nonWS = findEndOfWhiteSpace(d, lineStart, lineEnd);
        let refIndent: string;
        if (nonWS < offset && src[nonWS] === '{') {
          refIndent = src.slice(lineStart, nonWS);
        } else {
          const ref = indenter.getReferenceIndentation(offset);
          refIndent = ref ? ref.toString() : '';
        }

        const insertText = `${eolStr}${indentStr}${eolStr}${refIndent}`;
        return editor.edit(
          eb => eb.insert(position, insertText),
          { undoStopBefore: true, undoStopAfter: true }
        ).then(() => {
          const newPos = new vscode.Position(position.line + 1, indentStr.length);
          editor.selection = new vscode.Selection(newPos, newPos);
        });
      }

      // Normal case: insert newline + indent, consuming trailing whitespace
      const endPos = document.positionAt(offset + consumeLength);
      return editor.edit(
        eb => {
          // Remove trailing whitespace between cursor and contentStart
          if (consumeLength > 0) eb.delete(new vscode.Range(position, endPos));
          eb.insert(position, `${eolStr}${indentStr}`);
        },
        { undoStopBefore: true, undoStopAfter: true }
      ).then(() => {
        const newPos = new vscode.Position(position.line + 1, indentStr.length);
        editor.selection = new vscode.Selection(newPos, newPos);
      });

    } catch {
      // Fallback: just insert a newline
      return editor.edit(
        eb => eb.insert(position, eolStr),
        { undoStopBefore: true, undoStopAfter: true }
      );
    }
  }

  // ── Closing brace ─────────────────────────────────────────────────────────

  /**
   * Port of JavaAutoIndentStrategy.smartIndentAfterClosingBracket.
   *
   * Only re-indents if the line up to the cursor is pure whitespace (Eclipse: whiteend == c.offset).
   * Returns undefined when normal `}` typing should proceed.
   */
  handleClosingBrace(editor: vscode.TextEditor): Thenable<void> | undefined {
    const { document, selection } = editor;
    const position = selection.active;
    const { tabSize, useSpaces } = editorSettings(editor);

    const src    = document.getText();
    const offset = document.offsetAt(position);

    const d = new SimpleDocument(src);

    try {
      const lineInfo  = d.getLineInformationOfOffset(offset);
      const lineStart = lineInfo.getOffset();

      // Eclipse: whiteend = findEndOfWhiteSpace(d, start, c.offset)
      const whiteend = findEndOfWhiteSpace(d, lineStart, offset);

      // Only shift when line does not contain any text up to the closing bracket
      if (whiteend !== offset) return undefined;

      const scanner  = new JavaHeuristicScanner(d);
      const indenter = new JavaIndenter(d, scanner, tabSize, useSpaces);

      // Eclipse: int reference = indenter.findReferencePosition(c.offset, false, true, false, false)
      const reference = indenter.findReferencePosition(offset, false, true, false, false);
      if (reference === NOT_FOUND) return undefined;

      const indLine = d.getLineOfOffset(reference);
      const curLine = d.getLineOfOffset(offset);
      if (indLine === -1 || indLine === curLine) return undefined;

      // Take the indent of the reference line
      const refLineInfo   = d.getLineInformation(indLine);
      const refLineOffset = refLineInfo.getOffset();
      const refWhiteend   = findEndOfWhiteSpace(d, refLineOffset, refLineOffset + refLineInfo.getLength());
      const matchingIndent = src.slice(refLineOffset, refWhiteend);

      // Eclipse: replaceText = indent + existingTextBetweenWhiteendAndOffset + c.text (= '}')
      const existingText = src.slice(whiteend, offset);
      const replaceText  = matchingIndent + existingText + '}';

      const lineStartPos = document.positionAt(lineStart);
      const curPos       = position;
      const replaceRange = new vscode.Range(lineStartPos, curPos);

      return editor.edit(
        eb => eb.replace(replaceRange, replaceText),
        { undoStopBefore: true, undoStopAfter: true }
      ).then(() => {
        const newPos = new vscode.Position(position.line, replaceText.length);
        editor.selection = new vscode.Selection(newPos, newPos);
      });

    } catch {
      return undefined;
    }
  }
}
