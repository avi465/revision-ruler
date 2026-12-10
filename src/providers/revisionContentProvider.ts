import * as path from 'path';
import * as vscode from 'vscode';
import { GitService } from '../git/gitService';

export const DIFF_SCHEME = 'eclipse-rev-diff';
export const FILE_SCHEME = 'eclipse-rev-file';

export class RevisionContentProvider implements vscode.TextDocumentContentProvider {
  constructor(private readonly gitService: GitService) {}

  public async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const params = new URLSearchParams(uri.query);
    const repoRoot = params.get('repo');
    const hash = params.get('hash');

    if (!repoRoot || !hash) {
      return 'Missing repository or commit hash parameters.';
    }

    if (uri.scheme === DIFF_SCHEME) {
      try {
        return await this.gitService.getCommitDiff(repoRoot, hash);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return `Unable to load commit diff for ${hash}:\n${message}`;
      }
    }

    if (uri.scheme === FILE_SCHEME) {
      const relPath = params.get('path');
      if (!relPath) {
        return 'Missing relative file path parameter.';
      }
      try {
        return await this.gitService.getFileAtRevision(repoRoot, hash, relPath);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return `Unable to load ${relPath} at ${hash}:\n${message}`;
      }
    }

    return '';
  }

  public static createCommitDiffUri(repoRoot: string, hash: string): vscode.Uri {
    const shortHash = hash.slice(0, 7);
    const query = new URLSearchParams({ repo: repoRoot, hash }).toString();
    return vscode.Uri.from({
      scheme: DIFF_SCHEME,
      path: `/${shortHash}/commit-${shortHash}.diff`,
      query,
    });
  }

  public static createFileAtRevisionUri(
    repoRoot: string,
    hash: string,
    relativePath: string
  ): vscode.Uri {
    const shortHash = hash.slice(0, 7);
    const baseName = path.posix.basename(relativePath);
    const query = new URLSearchParams({
      repo: repoRoot,
      hash,
      path: relativePath,
    }).toString();

    return vscode.Uri.from({
      scheme: FILE_SCHEME,
      path: `/${shortHash}/${baseName}`,
      query,
    });
  }
}
