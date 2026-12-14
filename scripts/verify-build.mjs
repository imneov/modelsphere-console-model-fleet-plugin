import assert from 'node:assert/strict';
import { readFile, realpath } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import * as React from 'react';
import * as ReactDOM from 'react-dom';
import * as Router from 'react-router';
import * as Query from '@tanstack/react-query';
import * as Recharts from 'recharts';
import * as YAML from 'yaml';
import * as TailwindMerge from 'tailwind-merge';
import * as Clsx from 'clsx';

const metadata = JSON.parse(await readFile('frontend/metafile-iife.json', 'utf8'));
const inputs = Object.keys(metadata.inputs);
const duplicated = inputs.filter(path => /node_modules\/(react|react-dom|react-router|@tanstack\/react-query|@modelsphere\/ui|recharts|d3-[^/]+|yaml|tailwind-merge|clsx)\//.test(path));
assert.deepEqual(duplicated, [], 'shared dependencies must come from host shims');
assert.ok(inputs.some(path => path.endsWith('/react-dom-shim.mjs')));
assert.deepEqual(Object.values(metadata.outputs).flatMap(output => output.imports.filter(item => item.external)), []);
const code = await readFile('frontend/index.umd.js', 'utf8');
assert.doesNotMatch(code, /console\/web\/src|@\/shell|@\/modules/);
const candidates = JSON.parse(await readFile('frontend/candidates.json', 'utf8'));
for (const candidate of ['fleet:flex', 'fleet-wizard-sheet', 'ms-wizard-choice-card', 'font-mono']) assert.ok(candidates.includes(candidate), candidate);
for (const [source, output] of [
  ['components/inference-wizard.css', 'inferences-components-inference-wizard.css'],
  ['gpus-page.css', 'inferences-gpus-page.css'],
  ['site-profile.css', 'inferences-site-profile.css'],
]) assert.equal(await readFile(`frontend/${output}`, 'utf8'), await readFile(`src/inferences/${source}`, 'utf8'));
assert.ok((await readFile('frontend/inference-fleets.css', 'utf8')).includes(await readFile('src/creation.css', 'utf8')));

// Load the complete remote bundle against host boundaries. This verifies module
// initialization and registration, not visual rendering of the host UI components.
let definition, routes;
const namespaces = [];
const components = {};
const host = {
  React, ReactDOM, Recharts, YAML, TailwindMerge, Clsx, VERSION: '1.0.1',
  ui: new Proxy({}, { get: () => () => null }),
  business: { console: { Router, Query, registerI18n: name => namespaces.push(name) } },
  registerPlugin: value => { definition = value; },
  registerPluginComponent: (_name, key, value) => { components[key] = value; },
  registerPluginRoutes: (_name, value) => { routes = value; },
};
const context = { console, setTimeout, clearTimeout, URL, URLSearchParams, TextEncoder, TextDecoder, AbortController, __MODELSPHERE_SDK__: host };
context.window = context;
runInNewContext(code, context, { filename: 'index.umd.js' });
assert.equal(definition.name, 'inference-fleets');
assert.equal(Object.keys(routes).length, 13);
assert.equal(definition.menus.length, 6);
assert.ok(namespaces.includes('inferences'));
assert.equal(typeof components.MemberConfigEditor, 'function');
assert.equal(definition.playgroundTargets[0].catalogPath, '/inferences/catalog');
console.log(JSON.stringify({ sdk: await realpath('node_modules/@modelsphere/plugin-sdk'), sharedLibrariesBundled: duplicated, routes: Object.keys(routes), menus: definition.menus.length, namespaces, candidates: candidates.length, bundleBytes: Buffer.byteLength(code), customStylesheets: 4 }, null, 2));
