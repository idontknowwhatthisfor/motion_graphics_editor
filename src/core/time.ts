/**
 * Times are seconds, and adding or subtracting them leaves float noise: a comp
 * that starts at 0.7 s is at 0.10000000000000009 s when the time is 0.8, and at
 * 0.09999999999999998 s when 0.2 is taken from 0.3. Compare times with
 * `reached`, or what starts on a frame can show up one frame late.
 */

/** Times closer together than this are the same moment (a frame at 60 fps is 0.017 s). */
export const TIME_EPS = 1e-6;

/** Whether time t is at `start` or past it. */
export const reached = (t: number, start: number): boolean => t > start - TIME_EPS;
