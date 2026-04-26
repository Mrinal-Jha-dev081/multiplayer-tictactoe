import resolve from '@rollup/plugin-node-resolve';
import commonjs from '@rollup/plugin-commonjs';
import typescript from '@rollup/plugin-typescript';
import json from '@rollup/plugin-json';

export default {
  input: 'src/main.ts',
  output: {
    file: '../nakama/data/modules/main.js',
    format: 'es',
  },
  treeshake: false,
  external: ['nakama-runtime'],
  plugins: [
    resolve(),
    commonjs(),
    json(),
    typescript(),
  ],
};
