const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const yaml = require('js-yaml')
const { immutableSettingFromResponse } = require('../../scripts/immutable-release-guard.cjs')

const root = path.join(__dirname, '../..')

test('the immutable releases setting is read fail-closed', () => {
  assert.deepEqual(immutableSettingFromResponse({ ok: true, stdout: '{"enabled":true,"enforced_by_owner":false}', stderr: '' }), { enabled: true, enforcedByOwner: false })
  assert.deepEqual(immutableSettingFromResponse({ ok: true, stdout: '{"enabled":false}', stderr: '' }), { enabled: false, enforcedByOwner: false })
  assert.deepEqual(immutableSettingFromResponse({ ok: false, stdout: '', stderr: 'gh: Not Found (HTTP 404)' }), { enabled: false })
  // A token without access must stop publication, not be read as "enabled".
  assert.throws(() => immutableSettingFromResponse({ ok: false, stdout: '', stderr: 'gh: Resource not accessible by integration (HTTP 403)' }), /Could not read/)
})

for (const name of ['public-release', 'public-unsigned-beta']) {
  test(`${name}: assets are complete before publication, which is checked for immutability`, () => {
    const workflow = yaml.load(fs.readFileSync(path.join(root, `.github/workflows/${name}.yml`), 'utf8'))
    const steps = Object.values(workflow.jobs)[0].steps
    const index = (predicate) => steps.findIndex(predicate)
    const setting = index(step => step.run === 'node scripts/immutable-release-guard.cjs setting')
    const tag = index(step => /publish-source-snapshot/.test(step.run || ''))
    const upload = index(step => /publish-release-assets/.test(step.run || ''))
    const publish = index(step => /gh release edit/.test(step.run || '') && /--draft=false/.test(step.run || ''))
    const immutable = index(step => step.run === 'node scripts/immutable-release-guard.cjs release')
    assert.ok(setting >= 0 && setting < tag, 'the repository setting is checked before the public tag exists')
    assert.ok(tag < upload && upload < publish && publish < immutable)
    for (const step of [steps[setting], steps[immutable]]) assert.equal(step.if, 'inputs.publish')
    // Nothing uploads to, or rewrites assets of, a release after it is published.
    for (const step of steps.slice(publish + 1)) {
      assert.doesNotMatch(step.run || '', /gh release (upload|delete-asset)|publish-release-assets|linux-release-candidate\.cjs attach/)
    }
  })
}
