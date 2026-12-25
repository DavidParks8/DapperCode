#![forbid(unsafe_code)]

#[cfg(test)]
#[cfg_attr(coverage_nightly, coverage(off))]
#[path = "echo_cancel_tests.rs"]
mod tests;

use super::audio::{mean_abs_pcm, RTP_FRAME_SAMPLES, VAD_ECHO_TAIL_FRAMES, VAD_MIN_ONSET_MEAN};
use std::collections::VecDeque;

const TAPS: usize = 640; // 80 ms around the measured return delay.
const LEAD_SAMPLES: usize = 240; // Sound cards drift, so start 30 ms early.
const HISTORY_SAMPLES: usize = (VAD_ECHO_TAIL_FRAMES + 1) * RTP_FRAME_SAMPLES + TAPS;
const MATCH_FRAMES: usize = 40;
const MIN_MATCH_PER_MILLE: i128 = 810; // r >= 0.9
const MOVE_MARGIN_PER_MILLE: i128 = 300;
const MATCH_CONFIRM_FRAMES: usize = 5;
const MIN_REFERENCE_MEAN: u32 = 80;
const MIN_REFERENCE_ENERGY: i64 = 6_400_000; // A little louder than room tone.
const WEIGHT_SHIFT: u32 = 20;
const STEP_SHIFT: u32 = 12;
const MAX_LEAK_PER_MILLE: i64 = 250;

/// Removes our own voice from a speakerphone's microphone signal.
///
/// One filter adapts continuously. The other is only replaced when the adapting filter
/// explains the microphone better, so a person talking over us can't corrupt the output.
#[derive(Debug, Clone)]
pub(super) struct EchoCanceller {
    sent: Vec<i16>,
    levels: VecDeque<(i128, i128)>,
    delay_frames: Option<usize>,
    better_streak: usize,
    adapting: Vec<i64>,
    stable: Vec<i64>,
    adapting_error: i64,
    stable_error: i64,
    converged: bool,
    leak_per_mille: i64,
}

impl EchoCanceller {
    pub(super) fn new() -> Self {
        Self {
            sent: vec![0; HISTORY_SAMPLES],
            levels: VecDeque::with_capacity(VAD_ECHO_TAIL_FRAMES + MATCH_FRAMES),
            delay_frames: None,
            better_streak: 0,
            adapting: vec![0; TAPS],
            stable: vec![0; TAPS],
            adapting_error: 0,
            stable_error: 0,
            converged: false,
            leak_per_mille: MAX_LEAK_PER_MILLE,
        }
    }

    /// Returns the cleaned frame and, once an echo path is known, how much echo may be left.
    pub(super) fn process(
        &mut self,
        mic: &[i16; RTP_FRAME_SAMPLES],
        sent: &[i16; RTP_FRAME_SAMPLES],
    ) -> ([i16; RTP_FRAME_SAMPLES], Option<u32>) {
        self.sent.copy_within(RTP_FRAME_SAMPLES.., 0);
        self.sent[HISTORY_SAMPLES - RTP_FRAME_SAMPLES..].copy_from_slice(sent);
        if self.levels.len() >= VAD_ECHO_TAIL_FRAMES + MATCH_FRAMES {
            let _ = self.levels.pop_front();
        }
        self.levels.push_back((
            i128::from(mean_abs_pcm(mic)),
            i128::from(mean_abs_pcm(sent)),
        ));
        self.track_delay();
        let Some(delay) = self.delay_frames else {
            return (*mic, None);
        };
        let newest = HISTORY_SAMPLES
            - RTP_FRAME_SAMPLES
            - (delay * RTP_FRAME_SAMPLES).saturating_sub(LEAD_SAMPLES);
        self.cancel(mic, newest)
    }

    fn cancel(
        &mut self,
        mic: &[i16; RTP_FRAME_SAMPLES],
        newest: usize,
    ) -> ([i16; RTP_FRAME_SAMPLES], Option<u32>) {
        let mut clean = *mic;
        let mut echo = [0_i16; RTP_FRAME_SAMPLES];
        let mut errors = FrameErrors::default();
        for (offset, &sample) in mic.iter().enumerate() {
            let end = newest + offset + 1;
            let window = &self.sent[end - TAPS..end];
            let sample = i64::from(sample);
            let estimate = predict(&self.stable, window);
            clean[offset] = saturate(sample - estimate);
            echo[offset] = saturate(estimate);
            errors.mic += sample.pow(2);
            errors.stable += (sample - estimate).pow(2);
            errors.adapting += adapt(&mut self.adapting, window, sample).pow(2);
        }
        if mean_abs_pcm(&self.sent[newest + 1 - TAPS..=newest]) >= MIN_REFERENCE_MEAN {
            self.compare(&errors);
        }
        if !self.converged {
            return (*mic, None);
        }
        // A sound card can skip. Until the filter catches up, keep expecting an echo.
        let leftover = self.expect_leftover(mean_abs_pcm(&echo), mean_abs_pcm(&clean));
        if errors.stable > errors.mic {
            clean = *mic;
        }
        (clean, Some(leftover))
    }

    // Learn quickly from clean frames and slowly from loud ones, which may be a person.
    fn expect_leftover(&mut self, echo: u32, residual: u32) -> u32 {
        if echo >= VAD_MIN_ONSET_MEAN {
            let leak = i64::from(residual) * 1_000 / i64::from(echo);
            let change = leak.min(MAX_LEAK_PER_MILLE) - self.leak_per_mille;
            self.leak_per_mille += change / if change < 0 { 4 } else { 32 };
        }
        let expected = i64::from(echo) * self.leak_per_mille * 2 / 1_000;
        u32::try_from(expected).expect("bounded PCM level")
    }

    fn compare(&mut self, frame: &FrameErrors) {
        self.adapting_error += (frame.adapting - self.adapting_error) / 4;
        self.stable_error += (frame.stable - self.stable_error) / 4;
        if self.adapting_error < self.stable_error / 8 * 7 && frame.adapting < frame.mic / 2 {
            self.stable.copy_from_slice(&self.adapting);
            self.stable_error = self.adapting_error;
            self.converged = true;
        } else if self.converged && self.adapting_error > self.stable_error * 2 {
            self.adapting.copy_from_slice(&self.stable);
            self.adapting_error = self.stable_error;
        }
    }

    fn track_delay(&mut self) {
        let best = (0..=VAD_ECHO_TAIL_FRAMES)
            .filter_map(|delay| Some((self.similarity(delay)?, delay)))
            .max();
        let Some((score, delay)) = best else {
            return;
        };
        // Silence after a reply can line up with almost any delay. Only move a known path
        // when it no longer fits and the new one keeps winning.
        let better = score >= MIN_MATCH_PER_MILLE
            && self.delay_frames.is_none_or(|known| {
                known.abs_diff(delay) >= 2
                    && self
                        .similarity(known)
                        .is_some_and(|old| old + MOVE_MARGIN_PER_MILLE < score)
            });
        self.better_streak = if better { self.better_streak + 1 } else { 0 };
        if self.better_streak < MATCH_CONFIRM_FRAMES {
            return;
        }
        self.better_streak = 0;
        self.delay_frames = Some(delay);
        self.adapting.fill(0);
        self.stable.fill(0);
        self.converged = false;
        self.leak_per_mille = MAX_LEAK_PER_MILLE;
    }

    // Squared correlation of the two loudness envelopes, in thousandths.
    fn similarity(&self, delay: usize) -> Option<i128> {
        let recent = self.levels.iter().rev();
        let (mut n, mut x, mut y) = (0_i128, 0_i128, 0_i128);
        let (mut xx, mut yy, mut xy) = (0_i128, 0_i128, 0_i128);
        for (&(mic, _), &(_, sent)) in recent.clone().zip(recent.skip(delay)).take(MATCH_FRAMES) {
            if sent == 0 {
                continue;
            }
            n += 1;
            x += mic;
            y += sent;
            xx += mic * mic;
            yy += sent * sent;
            xy += mic * sent;
        }
        let covariance: i128 = n * xy - x * y;
        let spread: i128 = (n * xx - x.pow(2)) * (n * yy - y.pow(2));
        // Quiet or steady audio looks alike at every delay.
        let audible = y >= n * 100;
        (n >= 25 && audible && covariance > 0 && spread > 0)
            .then(|| covariance.pow(2) * 1_000 / spread)
    }
}

/// Squared error over one frame: with no filter, and with each of the two filters.
#[derive(Default)]
struct FrameErrors {
    mic: i64,
    adapting: i64,
    stable: i64,
}

/// Takes one normalized LMS step of 0.3 and returns the error before it.
fn adapt(weights: &mut [i64], window: &[i16], sample: i64) -> i64 {
    let error = sample - predict(weights, window);
    let energy: i64 = window.iter().map(|&x| i64::from(x).pow(2)).sum();
    if energy >= MIN_REFERENCE_ENERGY {
        let step = ((error * 3) << (WEIGHT_SHIFT + STEP_SHIFT)) / (energy * 10);
        for (weight, &x) in weights.iter_mut().zip(window) {
            *weight += (step * i64::from(x)) >> STEP_SHIFT;
        }
    }
    error
}

fn predict(weights: &[i64], window: &[i16]) -> i64 {
    let sum: i64 = weights
        .iter()
        .zip(window)
        .map(|(&weight, &x)| weight * i64::from(x))
        .sum();
    sum >> WEIGHT_SHIFT
}

fn saturate(sample: i64) -> i16 {
    i16::try_from(sample).unwrap_or(if sample < 0 { i16::MIN } else { i16::MAX })
}
