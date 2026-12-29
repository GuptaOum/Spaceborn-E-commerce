import { describe, expect, it } from 'vitest';
import { checkableWords, closestWord, editDistance } from '../src/catalog/spelling.js';

describe('search spelling', () => {
  it('counts a swap of two neighbouring letters as one edit', () => {
    expect(editDistance('ardiuno', 'arduino')).toBe(1);
    expect(editDistance('raspbery', 'raspberry')).toBe(1);
    expect(editDistance('motor', 'motor')).toBe(0);
    expect(editDistance('', 'abc')).toBe(3);
  });

  it('allows one wrong letter in a short word and two in a long one', () => {
    expect(closestWord('moter', ['Stepper Motor'])).toBe('motor');
    expect(closestWord('mothr', ['Metal Gear'])).toBeNull();
    expect(closestWord('utlrasonc', ['Ultrasonic Sensor'])).toBe('ultrasonic');
    expect(closestWord('zzqxvwk', ['Arduino Uno'])).toBeNull();
  });

  it('never checks part numbers or very short words', () => {
    expect(checkableWords('L298N dc moter esp32 Moter')).toEqual(['moter']);
  });
});
