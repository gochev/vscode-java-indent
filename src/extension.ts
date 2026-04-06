import * as vscode from 'vscode';
import { JavaAutoIndentHandler } from './autoIndentStrategy';

function isEnabled(): boolean {
  return vscode.workspace.getConfiguration('javaSmartIndent').get<boolean>('enabled', true);
}

export function activate(context: vscode.ExtensionContext): void {
  const handler = new JavaAutoIndentHandler();

  const enterCmd = vscode.commands.registerTextEditorCommand(
    'javaSmartIndent.enter',
    (editor) => {
      if (!isEnabled()) return vscode.commands.executeCommand('type', { text: '\n' });
      return handler.handleEnter(editor);
    }
  );

  const braceCmd = vscode.commands.registerTextEditorCommand(
    'javaSmartIndent.closingBrace',
    (editor) => {
      if (!isEnabled()) return vscode.commands.executeCommand('type', { text: '}' });
      const result = handler.handleClosingBrace(editor);
      if (result === undefined) return vscode.commands.executeCommand('type', { text: '}' });
      return result;
    }
  );

  context.subscriptions.push(enterCmd, braceCmd);
}

export function deactivate(): void { /* nothing */ }
