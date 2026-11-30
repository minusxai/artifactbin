/** `/install.sh`: the homepage's one-line installer, rendered for the origin that serves it; retired installers stay 404. */
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {describe,expect,it,onTestFinished} from 'vitest';
import {createAppServer} from '@/server/app';
import {tempDirSync} from '@artifactbin/test-support/temp-dir';
const app=()=>createAppServer({indexHtml:async()=>'<div>SPA</div>'});
describe('the skill installer',()=>{
 it('installs the skill of the origin that serves it',async()=>{
  const response=await app().request('http://127.0.0.1:3077/install.sh');
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toMatch(/^text\/plain/);
  const script=await response.text();
  expect(script.startsWith('#!/bin/sh\n')).toBe(true);
  expect(script).toContain("curl -fsSL 'http://127.0.0.1:3077/skills/artifactbin.zip'");
  expect(script).not.toContain('artifactbin.dev');
 });
 it('is, for production, byte for byte the script the project site served',async()=>{
  const script=await (await app().request('https://app.artifactbin.dev/install.sh')).text();
  // sha256 of https://artifactbin.dev/install.sh on 2026-11-30.
  expect(createHash('sha256').update(script).digest('hex')).toBe('125dbda003f7c2f350806ea0f35710cf8c02f7f7934e272417254652a3d10ba0');
 });
});
describe('retired executable installers',()=>{
 it('refuses executable entry points and stale static files',async()=>{
  const dir=tempDirSync('retired-installer-',onTestFinished);
  fs.mkdirSync(path.join(dir,'chat'));fs.writeFileSync(path.join(dir,'chat/install.sh'),'#!/bin/sh\necho stale');
  const server=createAppServer({indexHtml:async()=>'<div>SPA</div>',publicDir:dir});
  for(const route of ['/chat/install.sh','/chat/install.ps1','/chat/uninstall.sh','/chat/ensure-node.sh','/chat/ensure-node.ps1','/chat/install-node.sh','/chat/install-node.ps1','/chat/releases/stale']){
   const response=await server.request(route);expect(response.status,route).toBe(404);expect(await response.text()).not.toContain('echo stale');
  }
 });
});
