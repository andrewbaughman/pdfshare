import { build } from 'esbuild';
import { mkdir, copyFile } from 'node:fs/promises';
await mkdir('dist', { recursive: true });
await Promise.all(['index.html', 'delete.html', 'privacy.html', 'support.html', 'styles.css', 'favicon.svg', 'native-verification.html', 'native-verification.js'].map(name => copyFile(`web/${name}`, `dist/${name}`)));
await build({ entryPoints: ['web/app.ts'], bundle: true, minify: true, outfile: 'dist/app.js', target: 'es2022', legalComments: 'none' });
