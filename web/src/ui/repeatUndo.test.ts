import { readFileSync } from 'node:fs';
import { createElement, useRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { RecurrenceRule } from '../api/types.ts';
import { useRepeat, type RepeatChoice } from './RepeatMenu.tsx';

const start = { date: '2099-03-02', time: '10:30' };
const custom: RecurrenceRule = { freq: 'weekly', interval: 3, weekdays: [1, 4], time: '10:30' };

// Runs the steps one render apart, as posting and then Undo do, and returns what the form ends with.
function after(...steps: ((r: ReturnType<typeof useRepeat>) => void)[]) {
  let last: ReturnType<typeof useRepeat> | undefined;
  const Form = () => {
    const step = useRef(0);
    last = useRepeat('UTC');
    if (step.current < steps.length) steps[step.current++]!(last);
    return null;
  };
  renderToStaticMarkup(createElement(Form));
  return last!;
}

it.each<[string, RepeatChoice]>([['a preset', { preset: 'weekly' }], ['a custom rule', { preset: 'custom', rule: custom }]])('Undo of a recurring thread brings back %s and its start', (_name, choice) => {
  const set = (r: ReturnType<typeof useRepeat>) => { r.setChoice(choice); r.setStart(start); };
  let posted: ReturnType<typeof useRepeat> | undefined;
  const post = (r: ReturnType<typeof useRepeat>) => { posted = r; r.reset(); };
  expect(after(set, post).rule, 'control: posting clears it').toBeNull();
  const back = after(set, post, () => posted!.restore(posted!));
  expect(back).toMatchObject({ choice, start });
  expect(back.rule).toEqual(posted!.rule);
  expect(back.rule).not.toBeNull();
});

it('the new-thread form restores it with the text', () => {
  const source = readFileSync(new URL('../views/Dialogs.tsx', import.meta.url), 'utf8');
  const call = source.slice(source.indexOf('await createRecurring('));
  expect(call.slice(0, call.indexOf('finish();'))).toContain('repeat.restore(repeat)');
});
