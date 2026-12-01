/**
 * Markdown code block parser for extracting files from LLM responses.
 * 
 * Expected format:
 * ```typescript file=src/index.ts
 * console.log('hello');
 * ```
 * 
 * Requirements:
 * - Language identifier is required (e.g., typescript, javascript, python, json)
 * - `file=` attribute with relative path is required
 * - Code block must be properly closed with ```
 * - Path must be safe (no directory traversal)
 */

import { sep } from 'node:path';

export interface FileEntry {
  readonly path: string;
  readonly content: string;
  readonly language: string;
}

export interface ParseResult {
  readonly files: readonly FileEntry[];
  readonly errors: readonly ParseError[];
}

export interface ParseError {
  readonly message: string;
  readonly line: number;
  readonly column: number;
  readonly code: 'MISSING_LANGUAGE' | 'MISSING_FILE_ATTR' | 'UNCLOSED_BLOCK' | 'INVALID_PATH' | 'EMPTY_CONTENT';
}

/**
 * Parse markdown and extract file entries from code blocks.
 * 
 * Expected format:
 * ```language file=path/to/file.ext
 * code content
 * ```
 * 
 * @param markdown - Raw markdown text from LLM
 * @returns ParseResult with files and any parsing errors
 */
export function parseMarkdownCodeBlocks(markdown: string): ParseResult {
  const files: FileEntry[] = [];
  const errors: ParseError[] = [];
  
  // Regex to match fenced code blocks - requires language OR file attribute
  // Matches: ```language file=path, ```language, ``` file=path
  // Does NOT match: ``` (closing fence)
  const codeBlockRegex = /^```(\w+)(?:\s+file=([^\s]+))?\s*$|^```\s+file=([^\s]+)\s*$/gm;
  
  let match: RegExpExecArray | null;
  
  while ((match = codeBlockRegex.exec(markdown)) !== null) {
    const [fullMatch, language, filePathFromLang, filePathNoLang] = match;
    const filePath = filePathFromLang ?? filePathNoLang;
    const startLine = markdown.slice(0, match.index).split('\n').length;
    const startColumn = match.index - markdown.lastIndexOf('\n', match.index - 1);
    
    // Find the closing ```
    const codeStart = match.index + fullMatch.length;
    const closingFenceIndex = markdown.indexOf('\n```', codeStart);
    
    if (closingFenceIndex === -1) {
      errors.push({
        message: 'Unclosed code block',
        line: startLine,
        column: startColumn,
        code: 'UNCLOSED_BLOCK',
      });
      continue;
    }
    
    const codeContent = markdown.slice(codeStart, closingFenceIndex);
    
    // Validate language
    if (!language) {
      errors.push({
        message: 'Code block missing language identifier (e.g., ```typescript)',
        line: startLine,
        column: startColumn,
        code: 'MISSING_LANGUAGE',
      });
      continue;
    }
    
    // Validate file path
    if (!filePath) {
      errors.push({
        message: 'Code block missing required file= attribute (e.g., ```typescript file=src/index.ts)',
        line: startLine,
        column: startColumn,
        code: 'MISSING_FILE_ATTR',
      });
      continue;
    }
    
    // Validate path safety (no directory traversal)
    const pathValidation = validateFilePath(filePath);
    if (!pathValidation.valid) {
      errors.push({
        message: `Invalid file path "${filePath}": ${pathValidation.reason}`,
        line: startLine,
        column: startColumn,
        code: 'INVALID_PATH',
      });
      continue;
    }
    
    // Check for empty content
    if (codeContent.trim().length === 0) {
      errors.push({
        message: 'Code block has empty content',
        line: startLine,
        column: startColumn,
        code: 'EMPTY_CONTENT',
      });
      continue;
    }
    
    // Valid file entry
    files.push({
      path: filePath,
      content: codeContent,
      language,
    });
  }
  
  // Check for duplicate file paths
  const seenPaths = new Set<string>();
  for (const file of files) {
    if (seenPaths.has(file.path)) {
      errors.push({
        message: `Duplicate file path: ${file.path}`,
        line: 0,
        column: 0,
        code: 'INVALID_PATH',
      });
    }
    seenPaths.add(file.path);
  }
  
  return { files, errors };
}

function validateFilePath(filePath: string): { valid: boolean; reason: string } {
  // Must not be empty
  if (!filePath || filePath.trim().length === 0) {
    return { valid: false, reason: 'Empty path' };
  }
  
  // Must not be absolute
  if (filePath.startsWith('/') || /^[A-Za-z]:\\/.test(filePath)) {
    return { valid: false, reason: 'Absolute paths not allowed' };
  }
  
  // No directory traversal
  if (filePath.includes('..')) {
    return { valid: false, reason: 'Directory traversal (..) not allowed' };
  }
  
  // No absolute Windows paths
  if (/^[A-Za-z]:/.test(filePath)) {
    return { valid: false, reason: 'Windows absolute paths not allowed' };
  }
  
  // Normalize and check for traversal after resolution
  const normalized = filePath.split(sep).filter(p => p && p !== '.').join(sep);
  if (normalized.startsWith('..') || normalized.includes('..')) {
    return { valid: false, reason: 'Path resolves outside sandbox' };
  }
  
  // Check for suspicious patterns
  if (normalized.includes('~') || normalized.includes(':')) {
    return { valid: false, reason: 'Suspicious characters in path' };
  }
  
  return { valid: true, reason: '' };
}

/**
 * Write parsed files to a directory.
 * Creates parent directories as needed.
 * Validates paths again before writing.
 */
export async function writeFilesToDir(files: readonly FileEntry[], baseDir: string): Promise<void> {
  const { promises: fs } = await import('node:fs');
  const { mkdir } = await import('node:fs/promises');
  const { join, dirname } = await import('node:path');
  
  for (const file of files) {
    const validation = validateFilePath(file.path);
    if (!validation.valid) {
      throw new Error(`Invalid file path "${file.path}": ${validation.reason}`);
    }
    
    const targetPath = join(baseDir, file.path);
    const dir = dirname(targetPath);
    
    await mkdir(dir, { recursive: true });
    await fs.writeFile(targetPath, file.content, 'utf8');
  }
}