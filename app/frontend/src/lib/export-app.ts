import { ALLOWED_PATH_RULES } from './capabilities';
import type { FileMap } from './gitws';
import { appDependencies } from './preview';

const INDEX_HTML = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Atoms App</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="./src/main.tsx"></script>
  </body>
</html>
`;

export async function exportAppZip(files: FileMap, sha: string) {
  const sources = Object.fromEntries(Object.entries(files).filter(([path]) => {
    const parts = path.slice(1).split('/');
    return path.startsWith('/src/') && parts.every((part) => part && part !== '.' && part !== '..')
      && ALLOWED_PATH_RULES.some((rule) => rule.pattern.test(path));
  }));
  if (!sources['/src/main.tsx'] || !sources['/src/App.tsx']) throw new Error('快照缺少应用入口，无法导出。');

  const packageJson = {
    name: 'atoms-app',
    private: true,
    type: 'module',
    scripts: { dev: 'vite', build: 'vite build', preview: 'vite preview' },
    dependencies: appDependencies({ ...sources, '/package.json': files['/package.json'] || '{}' }),
    devDependencies: { vite: '^5.4.21' },
  };
  const archive = {
    ...sources,
    '/index.html': INDEX_HTML,
    '/package.json': JSON.stringify(packageJson, null, 2) + '\n',
    '/tsconfig.json': JSON.stringify({ compilerOptions: { jsx: 'react-jsx' } }, null, 2) + '\n',
    '/README.md': [
      '# Atoms App',
      '',
      `源码来自 Atoms Demo 的提交 \`${sha}\`。`,
      '',
      '解压后，在此目录运行 `npm install` 和 `npm run dev`。生产构建使用 `npm run build`。',
      '',
      '如应用使用平台 AI，需另外配置可访问的模型代理。导出包仅包含前端。',
      '',
    ].join('\n'),
  };
  const { strToU8, zipSync } = await import('fflate');
  const entries = Object.fromEntries(Object.entries(archive).map(([path, content]) => [path.slice(1), strToU8(content)]));
  return new Blob([new Uint8Array(zipSync(entries))], { type: 'application/zip' });
}

export async function downloadAppZip(files: FileMap, sha: string, projectName: string) {
  const blob = await exportAppZip(files, sha);
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  const name = projectName.replace(/[^\p{L}\p{N}_.-]+/gu, '-').replace(/^[.-]+|[.-]+$/g, '').slice(0, 60);
  link.href = url;
  link.download = `${name || 'atoms-app'}-${sha.slice(0, 7)}.zip`;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
