// Windowed-sinc rational resampler that streams, the same filter as src/audio/aec3.ts uses on
// the worker side. Devices rarely run at 24 kHz natively (WASAPI shared mode only offers the mix
// rate), so both directions go through one of these. A dependency like rubato would do it too,
// at several times the binary size.

pub struct Resampler {
    up: u64,
    down: u64,
    half: usize,
    weights: Vec<Vec<f32>>,
    // The last `hist.len()` inputs. 2*half taps, plus the inputs an output can still need after
    // the previous call stopped short of it: with a non-integer ratio like 44.1k -> 24k the next
    // output's window can start up to down/up samples before this call's input.
    hist: Vec<f32>,
    in_count: u64,
    out_count: u64,
    passthrough: bool,
}

fn gcd(a: u64, b: u64) -> u64 {
    if b == 0 {
        a
    } else {
        gcd(b, a % b)
    }
}

impl Resampler {
    pub fn new(from: u32, to: u32) -> Self {
        let g = gcd(from as u64, to as u64);
        let (up, down) = (to as u64 / g, from as u64 / g);
        let half = 16usize;
        let fc = (up as f64 / down as f64).min(1.0) * 0.95;
        let mut weights = Vec::with_capacity(up as usize);
        for p in 0..up {
            let frac = p as f64 / up as f64;
            let w: Vec<f32> = (0..2 * half)
                .map(|j| {
                    let d = frac + half as f64 - 1.0 - j as f64;
                    let sinc = if d == 0.0 {
                        fc
                    } else {
                        (std::f64::consts::PI * d * fc).sin() / (std::f64::consts::PI * d)
                    };
                    (sinc * (0.5 + 0.5 * (std::f64::consts::PI * d / half as f64).cos())) as f32
                })
                .collect();
            weights.push(w);
        }
        Resampler {
            up,
            down,
            half,
            weights,
            hist: vec![0.0; 2 * half + down.div_ceil(up) as usize],
            in_count: 0,
            out_count: 0,
            passthrough: up == down,
        }
    }

    // How far (in input samples) each output trails the input that determines it.
    pub fn lag(&self) -> f64 {
        if self.passthrough {
            0.0
        } else {
            self.half as f64
        }
    }

    pub fn ratio(&self) -> f64 {
        self.up as f64 / self.down as f64
    }

    // Appends to `out` exactly the outputs the input so far determines.
    pub fn process(&mut self, x: &[f32], out: &mut Vec<f32>) {
        if self.passthrough {
            out.extend_from_slice(x);
            return;
        }
        let h = 2 * self.half;
        let keep = self.hist.len();
        let mut ext = Vec::with_capacity(keep + x.len());
        ext.extend_from_slice(&self.hist);
        ext.extend_from_slice(x);
        let base = self.in_count as i64 - keep as i64;
        let total = self.in_count + x.len() as u64;
        let target = total * self.up / self.down;
        while self.out_count < target {
            let m = self.out_count;
            let p = (m * self.down) % self.up;
            let k0 = ((m * self.down - p) / self.up) as i64 - h as i64 + 1 - base;
            let w = &self.weights[p as usize];
            let mut s = 0f32;
            for j in 0..h {
                s += ext[(k0 + j as i64) as usize] * w[j];
            }
            out.push(s);
            self.out_count += 1;
        }
        self.in_count = total;
        self.hist.copy_from_slice(&ext[ext.len() - keep..]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(rate: f64, hz: f64, n: usize, offset: usize) -> Vec<f32> {
        (0..n).map(|i| (2.0 * std::f64::consts::PI * hz * (i + offset) as f64 / rate).sin() as f32 * 0.5).collect()
    }

    #[test]
    fn equal_rates_pass_through_untouched() {
        let mut r = Resampler::new(24000, 24000);
        let mut out = Vec::new();
        r.process(&[0.1, 0.2, 0.3], &mut out);
        assert_eq!(out, vec![0.1, 0.2, 0.3]);
        assert_eq!(r.lag(), 0.0);
    }

    #[test]
    fn output_count_follows_the_ratio_whatever_the_chunking() {
        for (from, to) in [(48000, 24000), (24000, 48000), (44100, 24000), (24000, 44100)] {
            let mut r = Resampler::new(from, to);
            let mut out = Vec::new();
            let mut fed = 0u64;
            for n in [1usize, 7, 480, 1000, 3, 441] {
                r.process(&vec![0.0; n], &mut out);
                fed += n as u64;
                assert_eq!(out.len() as u64, fed * to as u64 / from as u64, "{from}->{to}");
            }
        }
    }

    #[test]
    fn a_tone_comes_out_at_the_same_level_and_delayed_by_the_lag() {
        // 1 kHz at 48k -> 24k, fed in odd chunk sizes: compare against the ideal tone at 24k shifted
        // by the reported lag.
        let mut r = Resampler::new(48000, 24000);
        let input = tone(48000.0, 1000.0, 48000, 0);
        let mut out = Vec::new();
        for c in input.chunks(333) {
            r.process(c, &mut out);
        }
        let lag_out = r.lag() * r.ratio();
        let mut err = 0f64;
        let mut n = 0;
        for (i, &y) in out.iter().enumerate().skip(200) {
            let t = i as f64 - lag_out;
            let ideal = (2.0 * std::f64::consts::PI * 1000.0 * t / 24000.0).sin() * 0.5;
            err += (y as f64 - ideal).powi(2);
            n += 1;
        }
        let rms = (err / n as f64).sqrt();
        assert!(rms < 0.01, "rms error {rms}");
    }

    #[test]
    fn content_above_the_new_nyquist_is_removed() {
        let mut r = Resampler::new(48000, 24000);
        let input = tone(48000.0, 18000.0, 24000, 0);
        let mut out = Vec::new();
        r.process(&input, &mut out);
        let peak = out.iter().skip(100).fold(0f32, |a, &b| a.max(b.abs()));
        assert!(peak < 0.05, "aliased peak {peak}");
    }
}
