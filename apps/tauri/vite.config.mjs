// Derived from SoloMD v5.0.21 Vite setup; all paths resolve from this file.
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
const path = relative => fileURLToPath(new URL(relative, import.meta.url))
const texmathImporter = /[/\\]markdown-it-texmath[/\\]/
const texmathKatex = importer => texmathImporter.test(importer ?? '')
  ? realpathSync(path('../../node_modules/katex/dist/katex.mjs'))
  : undefined
export default defineConfig({
 resolve:{dedupe:['vue']},
 root:path('./src/'),plugins:[vue(),{
  name:'fromd-texmath-katex',
  enforce:'pre',
  resolveId(id, importer, options) {
   if (id === 'katex' && options.custom?.['node-resolve']?.isRequire) return texmathKatex(importer)
  },
 }],clearScreen:false,
 // Vite's dev dependency optimizer resolves CommonJS imports with esbuild.
 optimizeDeps:{esbuildOptions:{plugins:[{
  name:'fromd-texmath-katex',
  setup(build) {
   build.onResolve({filter:/^katex$/}, ({importer, kind}) => {
    const resolved = kind === 'require-call' && texmathKatex(importer)
    if (resolved) return {path:resolved}
   })
  },
 }]}},
 server:{host:'127.0.0.1',port:1420,strictPort:true,fs:{allow:[path('./'),path('../../packages/editor'),path('../../node_modules')]}},
 build:{outDir:path('./dist/'),emptyOutDir:true,rollupOptions:{input:path('./src/index.html')}}
})
