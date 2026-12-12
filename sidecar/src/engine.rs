// The device-independent halves of each direction, so they can be tested without a sound card:
// `Player` turns the queue of session-rate samples into device-rate output and says which
// samples went out and when they will be heard; `Capturer` turns device-rate input into
// fixed-size session-rate frames stamped with when their first sample was captured.
use crate::resample::Resampler;
use std::collections::VecDeque;

pub struct Consumed {
    pub first: u64,
    pub count: u32,
    pub due_us: i64,
}

pub struct Player {
    queue: VecDeque<i16>,
    // Stream index of queue[0]: every sample ever queued has one, dropped or played.
    head: u64,
    resampler: Resampler,
    // Device-rate samples already resampled but not yet handed to the device.
    pending: VecDeque<f32>,
    device_rate: u32,
    scratch_in: Vec<f32>,
    scratch_out: Vec<f32>,
}

impl Player {
    pub fn new(session_rate: u32, device_rate: u32) -> Self {
        Player {
            queue: VecDeque::new(),
            head: 0,
            resampler: Resampler::new(session_rate, device_rate),
            pending: VecDeque::new(),
            device_rate,
            scratch_in: Vec::new(),
            scratch_out: Vec::new(),
        }
    }

    pub fn push(&mut self, pcm: &[i16]) {
        self.queue.extend(pcm.iter().copied());
    }

    // Drops everything not yet resampled. What is already resampled (less than one device
    // callback) still plays: it was reported as consumed when it was taken.
    pub fn flush(&mut self) -> u64 {
        let n = self.queue.len() as u64;
        self.queue.clear();
        self.head += n;
        n
    }

    // Fills `out` (mono, device rate) for a callback whose first sample sounds at `due_us`.
    // Silence where the queue runs dry; the samples taken from the queue are reported, with the
    // time the first of them will sound.
    pub fn fill(&mut self, out: &mut [f32], due_us: i64) -> Option<Consumed> {
        let ratio = self.resampler.ratio();
        let lag_out = self.resampler.lag() * ratio;
        let mut report: Option<Consumed> = None;
        while self.pending.len() < out.len() {
            let need = out.len() - self.pending.len();
            // Enough input for `need` outputs, plus one for the rounding.
            let take = ((need as f64 / ratio).ceil() as usize).max(1);
            self.scratch_in.clear();
            let real = take.min(self.queue.len());
            if real > 0 {
                // Where this chunk's first sample lands, counted from the start of this callback.
                let at = self.pending.len() as f64 + lag_out;
                let due = due_us + (at * 1e6 / self.device_rate as f64).round() as i64;
                match &mut report {
                    None => report = Some(Consumed { first: self.head, count: real as u32, due_us: due }),
                    Some(r) => r.count += real as u32,
                }
                for s in self.queue.drain(..real) {
                    self.scratch_in.push(s as f32 / 32768.0);
                }
                self.head += real as u64;
            }
            // Past the end of the queue the device still needs feeding: silence, through the same
            // filter so a reply's tail rings out instead of being cut.
            self.scratch_in.resize(take, 0.0);
            self.scratch_out.clear();
            self.resampler.process(&self.scratch_in, &mut self.scratch_out);
            self.pending.extend(self.scratch_out.iter().copied());
        }
        for o in out.iter_mut() {
            *o = self.pending.pop_front().unwrap_or(0.0);
        }
        report
    }
}

pub struct Capturer {
    resampler: Resampler,
    frame: usize,
    acc: Vec<i16>,
    session_rate: u32,
    device_rate: u32,
    scratch: Vec<f32>,
}

impl Capturer {
    pub fn new(device_rate: u32, session_rate: u32, frame: usize) -> Self {
        Capturer {
            resampler: Resampler::new(device_rate, session_rate),
            frame,
            acc: Vec::with_capacity(frame * 2),
            session_rate,
            device_rate,
            scratch: Vec::new(),
        }
    }

    // `mono` was captured starting at `captured_us`. Returns each completed frame with the
    // capture time of its first sample.
    pub fn push(&mut self, mono: &[f32], captured_us: i64) -> Vec<(i64, Vec<i16>)> {
        self.scratch.clear();
        self.resampler.process(mono, &mut self.scratch);
        // The resampler runs `lag` input samples behind: its first output this time stands for
        // the input that long before this batch's first sample.
        let first_out_us = captured_us - (self.resampler.lag() * 1e6 / self.device_rate as f64).round() as i64;
        let us_per = 1e6 / self.session_rate as f64;
        // Samples already in the accumulator came before this batch.
        let mut start_offset = -(self.acc.len() as i64);
        let mut frames = Vec::new();
        for &v in &self.scratch {
            let s = (v * 32768.0).round().clamp(-32768.0, 32767.0) as i16;
            self.acc.push(s);
            if self.acc.len() == self.frame {
                let t = first_out_us + (start_offset as f64 * us_per).round() as i64;
                frames.push((t, std::mem::take(&mut self.acc)));
                self.acc.reserve(self.frame);
                start_offset += self.frame as i64;
            }
        }
        frames
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn played_samples_are_reported_once_with_their_indices() {
        let mut p = Player::new(24000, 24000);
        p.push(&[1000; 300]);
        let mut out = vec![0f32; 256];
        let r = p.fill(&mut out, 1_000).unwrap();
        assert_eq!((r.first, r.count, r.due_us), (0, 256, 1_000));
        let r = p.fill(&mut out, 11_667).unwrap();
        assert_eq!((r.first, r.count), (256, 44));
        assert!(out[..44].iter().all(|&s| (s - 1000.0 / 32768.0).abs() < 1e-6));
        assert!(out[44..].iter().all(|&s| s == 0.0), "silence after the queue runs dry");
        assert!(p.fill(&mut out, 22_334).is_none(), "nothing queued, nothing reported");
    }

    #[test]
    fn a_flush_drops_the_queue_and_indices_carry_on() {
        let mut p = Player::new(24000, 24000);
        p.push(&[1; 100]);
        let mut out = vec![0f32; 40];
        p.fill(&mut out, 0).unwrap();
        assert_eq!(p.flush(), 60);
        p.push(&[2; 10]);
        let r = p.fill(&mut out, 0).unwrap();
        assert_eq!((r.first, r.count), (100, 10));
    }

    #[test]
    fn upsampling_reports_due_times_that_include_the_filter_lag() {
        // 24k -> 48k: 480 device samples need 240 session samples (+1 for rounding).
        let mut p = Player::new(24000, 48000);
        p.push(&vec![0; 24000]);
        let mut out = vec![0f32; 480];
        let r = p.fill(&mut out, 0).unwrap();
        assert_eq!(r.first, 0);
        // lag: 16 input samples = 32 output samples = 667 us at 48k.
        assert_eq!(r.due_us, 667);
        let r2 = p.fill(&mut out, 10_000).unwrap();
        assert_eq!(r2.first, r.count as u64, "contiguous across callbacks");
        // The second chunk lands after what was left over from the first callback.
        let total: u64 = r.count as u64 + r2.count as u64;
        assert!((total as i64 - 480).abs() <= 2, "two 10 ms callbacks take ~20 ms of input: {total}");
    }

    #[test]
    fn capture_frames_are_fixed_size_and_stamped_contiguously() {
        let mut c = Capturer::new(24000, 24000, 480);
        let mut frames = Vec::new();
        let mut t = 0i64;
        for n in [100usize, 700, 300, 340] {
            frames.extend(c.push(&vec![0.25; n], t));
            t += (n as i64) * 1_000_000 / 24000;
        }
        assert_eq!(frames.len(), 3);
        assert!(frames.iter().all(|(_, f)| f.len() == 480 && f.iter().all(|&s| s == 8192)));
        assert!(frames[0].0.abs() <= 1, "{}", frames[0].0);
        assert!((frames[1].0 - 20_000).abs() <= 1, "{}", frames[1].0);
        assert!((frames[2].0 - 40_000).abs() <= 1, "{}", frames[2].0);
    }

    #[test]
    fn capture_at_48k_yields_24k_frames_shifted_by_the_lag() {
        let mut c = Capturer::new(48000, 24000, 480);
        let frames = c.push(&vec![0.0; 4800], 1_000_000);
        assert_eq!(frames.len(), 5);
        // 16 samples at 48k = 333 us earlier than the callback's own capture time.
        assert_eq!(frames[0].0, 1_000_000 - 333);
        assert_eq!(frames[1].0 - frames[0].0, 20_000);
    }
}
