import { test } from 'node:test'
import assert from 'node:assert/strict'
import { keepCodes, importedFiles, trackCleanupEnabled, setTrackCleanup } from '../server/trackCleanup.js'

test('keepCodes: English titles keep English only', () => {
  assert.deepEqual(keepCodes({ id: 1, name: 'English' }), ['eng', 'en'])
  assert.deepEqual(keepCodes(null), ['eng', 'en'])
})

test('keepCodes: foreign titles keep English and their original language', () => {
  assert.deepEqual(keepCodes({ name: 'Japanese' }), ['eng', 'en', 'jpn', 'ja'])
  assert.ok(keepCodes({ name: 'German' }).includes('ger') && keepCodes({ name: 'German' }).includes('deu'))
})

test('keepCodes: an unknown original language means leave the file alone', () => {
  assert.equal(keepCodes({ name: 'Klingon' }), null)
})

test('importedFiles: Radarr import', () => {
  const files = importedFiles({ eventType: 'Download', movie: { id: 7, title: 'Klara and the Sun', year: 2026, folderPath: '/data/media/movies/Klara' }, movieFile: { relativePath: 'Klara.mkv' } })
  assert.deepEqual(files, [{ kind: 'movie', arrId: 7, arrPath: '/data/media/movies/Klara/Klara.mkv', label: 'Klara and the Sun (2026)' }])
})

test('importedFiles: Sonarr import prefers the full path, handles several files', () => {
  const files = importedFiles({
    eventType: 'Download', series: { id: 662, title: 'Harry Potter', path: '/data/media/tvshows/Harry Potter' },
    episodeFiles: [{ path: '/data/media/tvshows/Harry Potter/Season 1/e1.mkv' }, { relativePath: 'Season 1/e2.mkv' }],
  })
  assert.deepEqual(files.map((f) => f.arrPath), ['/data/media/tvshows/Harry Potter/Season 1/e1.mkv', '/data/media/tvshows/Harry Potter/Season 1/e2.mkv'])
  assert.equal(files[0].kind, 'series')
  assert.equal(files[0].label, 'Harry Potter · e1.mkv')
})

test('importedFiles: tests, grabs and renames are ignored', () => {
  assert.deepEqual(importedFiles({ eventType: 'Test', series: { id: 1 } }), [])
  assert.deepEqual(importedFiles({ eventType: 'Grab', movie: { id: 1 } }), [])
  assert.deepEqual(importedFiles({ eventType: 'Download', movie: { id: 1 }, movieFile: {} }), [])
})

test('the switch defaults to on and remembers off', () => {
  assert.equal(trackCleanupEnabled(), true)
  setTrackCleanup(false)
  assert.equal(trackCleanupEnabled(), false)
  setTrackCleanup(true)
  assert.equal(trackCleanupEnabled(), true)
})
