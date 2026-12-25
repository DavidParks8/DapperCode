use super::super::audio::tests::encode_mulaw_frame;
use super::super::audio::{TelephonyVad, VadEvent, RTP_FRAME_SAMPLES};

const DELAY_SAMPLES: usize = 3_737; // 467 ms, between two RTP frames.

/// Deterministic noise with a syllable-like loudness pattern.
fn babble(frames: usize, mut seed: u32, peak: i32) -> Vec<i16> {
    let mut last = 0;
    let mut level = 0;
    (0..frames * RTP_FRAME_SAMPLES)
        .map(|index| {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            if index % 800 == 0 {
                level = i32::try_from(seed >> 24).unwrap() * peak / 255;
            }
            let noise = i32::try_from(seed >> 17).unwrap() - 16_384;
            last = i32::midpoint(last, noise);
            i16::try_from(last * level / 16_384).unwrap()
        })
        .collect()
}

// Louder than the original, with a second reflection from the room.
fn speakerphone(sent: &[i16], person: &[i16]) -> Vec<i16> {
    let at = |index: usize, delay: usize| {
        index
            .checked_sub(delay)
            .map_or(0, |past| i32::from(sent[past]))
    };
    person
        .iter()
        .enumerate()
        .map(|(index, &voice)| {
            let echo = at(index, DELAY_SAMPLES) * 17 / 10 - at(index, DELAY_SAMPLES + 90) / 2;
            i16::try_from(echo + i32::from(voice)).unwrap()
        })
        .collect()
}

fn run_call(sent: &[i16], mic: &[i16]) -> (Vec<usize>, Vec<Vec<i16>>) {
    let mut vad = TelephonyVad::new();
    let (mut interruptions, mut clips) = (Vec::new(), Vec::new());
    for (index, (out, input)) in sent
        .chunks_exact(RTP_FRAME_SAMPLES)
        .zip(mic.chunks_exact(RTP_FRAME_SAMPLES))
        .enumerate()
    {
        let playing = out.iter().any(|&sample| sample != 0);
        let out = encode_mulaw_frame(out.try_into().unwrap());
        let input = encode_mulaw_frame(input.try_into().unwrap());
        match vad.process_mulaw_frame(&input, &out, playing) {
            Some(VadEvent::BargeIn) => interruptions.push(index),
            Some(VadEvent::UtteranceComplete(clip)) => clips.push(clip),
            None => {}
        }
    }
    (interruptions, clips)
}

fn sent_reply() -> Vec<i16> {
    let mut sent = babble(300, 7, 6_000);
    sent.resize(400 * RTP_FRAME_SAMPLES, 0);
    sent
}

#[test]
fn loud_speakerphone_echo_is_never_mistaken_for_the_caller() {
    let sent = sent_reply();
    let mic = speakerphone(&sent, &vec![0; sent.len()]);
    let (interruptions, clips) = run_call(&sent, &mic);
    assert!(interruptions.is_empty(), "{interruptions:?}");
    assert!(clips.is_empty());
}

#[test]
fn caller_talking_over_a_louder_echo_is_heard_clearly() {
    let sent = sent_reply();
    let start = 220;
    let voice = babble(60, 99, 14_000);
    let mut person = vec![0; sent.len()];
    let from = start * RTP_FRAME_SAMPLES;
    person[from..from + voice.len()].copy_from_slice(&voice);
    let (interruptions, clips) = run_call(&sent, &speakerphone(&sent, &person));
    assert!(
        matches!(interruptions[..], [at] if (start..start + 25).contains(&at)),
        "{interruptions:?}",
    );
    let [clip] = &clips[..] else {
        panic!("expected one utterance, got {}", clips.len());
    };
    // The recognizer must get all of the caller's words, not a mix of both voices.
    let square = |sample: i64| sample.pow(2);
    let power: i64 = voice.iter().map(|&want| square(i64::from(want))).sum();
    let error = clip
        .windows(voice.len())
        .map(|heard| {
            heard
                .iter()
                .zip(&voice)
                .map(|(&got, &want)| square(i64::from(got) - i64::from(want)))
                .sum::<i64>()
        })
        .min()
        .expect("the start of the interruption is missing");
    assert!(error * 4 < power, "error {error}, speech {power}");
}
