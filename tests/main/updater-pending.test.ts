import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { findPreparedUpdate, pendingUpdatePath, readPendingUpdate, stagePendingUpdate, updateCacheKey, validPendingUpdate } from '../../src/main/updater-pending.ts'

test('a prepared update survives offline until the new version removes its marker', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vast-pending-'))
  t.after(() => rm(root, { recursive:true, force:true }))
  const executable = join(root,'install','Vast.exe')
  const profile = join(root,'custom profile')
  const cacheRoot = join(root,'cache')
  const record = { version:'0.2.8',executable,installer:join(cacheRoot,'vast-update-'+updateCacheKey(executable,profile),'pending','setup.exe'),sha512:Buffer.alloc(64).toString('base64'),automatic:true }
  await stagePendingUpdate(record,profile)
  const options = {executable,profile,cacheRoot,currentVersion:'0.2.7'}
  assert.equal((await findPreparedUpdate(options))?.version,'0.2.8')
  assert.equal(await findPreparedUpdate({...options,currentVersion:'0.2.8'}),undefined)
  assert.equal(await readPendingUpdate(pendingUpdatePath(executable,profile)),undefined)
})

test('repeated feed checks preserve failed attempt count and opt-out', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vast-pending-'))
  t.after(() => rm(root, { recursive:true, force:true }))
  const executable = join(root,'Vast.exe'), profile = join(root,'profile'), cacheRoot = join(root,'cache')
  const record = {version:'0.2.8',executable,installer:join(cacheRoot,'vast-update-'+updateCacheKey(executable,profile),'pending','setup.exe'),sha512:Buffer.alloc(64).toString('base64'),automatic:true}
  await stagePendingUpdate(record,profile)
  const file = pendingUpdatePath(executable,profile)
  await writeFile(file,'\uFEFF'+JSON.stringify({...record,attempts:3}))
  await stagePendingUpdate(record,profile)
  assert.equal(JSON.parse(await readFile(file,'utf8')).attempts,3)
  const options = {executable,profile,cacheRoot,currentVersion:'0.2.7'}
  assert.equal((await findPreparedUpdate(options))?.attempts,3)
  await stagePendingUpdate({...record,version:'0.2.9',automatic:false},profile)
  assert.equal((await findPreparedUpdate(options))?.automatic,false)
  await stagePendingUpdate({...record,version:'0.2.9',automatic:true},profile)
  assert.equal((await findPreparedUpdate(options))?.version,'0.2.9')
})

test('pending metadata cannot select another installation or a file outside its own cache', () => {
  const executable = join(tmpdir(),'Vast.exe'), profile = join(tmpdir(),'profile'), cacheRoot = join(tmpdir(),'cache')
  const record = {version:'0.2.8',executable,installer:join(cacheRoot,'vast-update-'+updateCacheKey(executable,profile),'pending','setup.exe'),sha512:Buffer.alloc(64).toString('base64'),automatic:true,attempts:0}
  assert.equal(validPendingUpdate(record,executable,profile,cacheRoot),true)
  for (const patch of [{executable:join(tmpdir(),'other.exe')},{installer:join(cacheRoot,'other.exe')},{sha512:'bad'},{version:'invalid'},{attempts:-1},{attempts:4},{automatic:'true'}]) {
    assert.equal(validPendingUpdate({...record,...patch},executable,profile,cacheRoot),false)
  }
})
