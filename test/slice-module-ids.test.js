import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DECISION_ID, SLICE_ID, SUB_SLICE_ID, isSliceId, nextDecisionId, nextSliceId, usedIds
} from '../lib/slice-module/ids.js'

test('slice id patterns accept top-level and sub-slice ids only', () => {
  assert.equal(SLICE_ID.test('S01'), true)
  assert.equal(SLICE_ID.test('S99'), true)
  assert.equal(SLICE_ID.test('S1'), false)
  assert.equal(SLICE_ID.test('S010'), false)
  assert.equal(SUB_SLICE_ID.test('S01-a'), true)
  assert.equal(SUB_SLICE_ID.test('S01-SE'), true)
  assert.equal(SUB_SLICE_ID.test('S01-SP'), true)
  assert.equal(SUB_SLICE_ID.test('S01-AB'), false)
  assert.equal(SUB_SLICE_ID.test('S01-a2'), false)
  assert.equal(DECISION_ID.test('D01'), true)
  assert.equal(DECISION_ID.test('D100'), true)
  assert.equal(DECISION_ID.test('D1'), false)
})

test('isSliceId tells slices from other ids', () => {
  assert.equal(isSliceId('S01'), true)
  assert.equal(isSliceId('S02-b'), true)
  assert.equal(isSliceId('D01'), false)
  assert.equal(isSliceId('s01'), false)
  assert.equal(isSliceId(undefined), false)
  assert.equal(isSliceId(7), false)
})

test('nextDecisionId starts at two digits and keeps counting', () => {
  assert.equal(nextDecisionId([]), 'D01')
  assert.equal(nextDecisionId([{ id: 'D09' }]), 'D10')
  assert.equal(nextDecisionId([{ id: 'D01' }, { id: 'D09' }]), 'D10')
  assert.equal(nextDecisionId([{ id: 'D99' }]), 'D100')
  assert.equal(nextDecisionId([{ id: 'D100' }]), 'D101')
  assert.equal(nextDecisionId([{ id: 'D01' }, 'D03', { text: '没有编号' }]), 'D04')
})

test('nextSliceId counts only top-level slice ids', () => {
  assert.equal(nextSliceId([]), 'S01')
  assert.equal(nextSliceId([{ id: 'S01' }, { id: 'S02-a' }]), 'S02')
  assert.equal(nextSliceId([{ id: 'S09' }]), 'S10')
  assert.equal(nextSliceId(['S01', 'S02']), 'S03')
})

test('usedIds keeps module order and drops duplicates', () => {
  const module = {
    slices: [{ id: 'S01' }, { id: 'S02' }, { id: 'S01' }, { id: '' }],
    contract: { decisions: [{ id: 'D01' }, 'D02', { id: 'S01' }, { id: 'D01' }] }
  }
  assert.deepEqual(usedIds(module), ['S01', 'S02', 'D01', 'D02'])
  assert.deepEqual(usedIds({}), [])
  assert.deepEqual(usedIds(undefined), [])
})