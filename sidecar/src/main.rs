// orca-voice-audio: mic capture and speaker playback for the voice-chat plugin, on any OS cpal
// supports. Device I/O only: echo cancellation stays in the worker (wasm AEC3), so it is the same
// canceller everywhere, and this process only has to say exactly when each sample was captured
// and when each played sample will be heard. The protocol is in proto.rs.
//
//   orca-voice-audio run --rate 24000 --frame-ms 20 [--input MATCH] [--output MATCH]
//   orca-voice-audio list
mod engine;
mod proto;
mod resample;

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, Sample, SampleFormat, SizedSample, StreamConfig, SupportedStreamConfig};
use engine::{Capturer, Player};
use std::io::{self, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

static START: OnceLock<Instant> = OnceLock::new();

fn now_us() -> i64 {
    START.get_or_init(Instant::now).elapsed().as_micros() as i64
}

// Written to stdout by one thread, in the order sent, so a 'C' sent under the player's lock can
// never overtake the 'D' of a flush that came after it. An empty message means: exit now.
type Out = Sender<Vec<u8>>;

fn spawn_writer() -> Out {
    let (tx, rx) = mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || {
        let stdout = io::stdout();
        let mut out = stdout.lock();
        for msg in rx {
            if msg.is_empty() {
                let _ = out.flush();
                std::process::exit(3);
            }
            if out.write_all(&msg).and_then(|_| out.flush()).is_err() {
                // The worker is gone; nobody is listening.
                std::process::exit(0);
            }
        }
    });
    tx
}

struct Args {
    cmd: String,
    rate: u32,
    frame_ms: u32,
    input: String,
    output: String,
}

fn parse_args() -> Result<Args, String> {
    let mut a = Args { cmd: String::new(), rate: 24000, frame_ms: 20, input: String::new(), output: String::new() };
    let mut it = std::env::args().skip(1);
    while let Some(arg) = it.next() {
        let mut val = |name: &str| it.next().ok_or(format!("{name} needs a value"));
        match arg.as_str() {
            "--rate" => a.rate = val("--rate")?.parse().map_err(|_| "bad --rate")?,
            "--frame-ms" => a.frame_ms = val("--frame-ms")?.parse().map_err(|_| "bad --frame-ms")?,
            "--input" => a.input = val("--input")?,
            "--output" => a.output = val("--output")?,
            "--version" | "-V" => a.cmd = "version".into(),
            "run" | "list" if a.cmd.is_empty() => a.cmd = arg,
            other => return Err(format!("unknown argument {other}")),
        }
    }
    if a.rate < 8000 || a.rate > 192000 || a.frame_ms == 0 || a.frame_ms > 200 {
        return Err("rate or frame length out of range".into());
    }
    Ok(a)
}

// Index of the device whose name or id contains `needle` (case-insensitive). PulseAudio lists a
// monitor source for every sink; matching "Arctis" must find the headset's mic, not the monitor
// of its speakers, so monitors are skipped for input.
fn best_match(cands: &[(String, String)], needle: &str, input: bool) -> Option<usize> {
    let n = needle.trim().to_lowercase();
    if n.is_empty() {
        return None;
    }
    cands.iter().position(|(name, id)| {
        let monitor = id.ends_with(".monitor") || name.starts_with("Monitor of ");
        !(input && monitor && !n.contains("monitor")) && (name.to_lowercase().contains(&n) || id.to_lowercase().contains(&n))
    })
}

fn describe(d: &cpal::Device) -> (String, String) {
    let id = d.id().map(|i| i.id().to_string()).unwrap_or_default();
    (d.to_string(), id)
}

fn pick(host: &cpal::Host, input: bool, needle: &str) -> Result<(cpal::Device, bool), String> {
    let list: Vec<cpal::Device> = if input {
        host.input_devices().map(|d| d.collect()).unwrap_or_default()
    } else {
        host.output_devices().map(|d| d.collect()).unwrap_or_default()
    };
    let names: Vec<(String, String)> = list.iter().map(describe).collect();
    if let Some(i) = best_match(&names, needle, input).filter(|&i| !behind_sound_server(&names) || is_server_pcm(&names[i].1)) {
        return Ok((list[i].clone(), true));
    }
    let d = if input { host.default_input_device() } else { host.default_output_device() };
    d.map(|d| (d, false)).ok_or_else(|| format!("no {} device", if input { "input" } else { "output" }))
}

// ALSA with PipeWire or PulseAudio running: the matching names are raw cards (hw:, sysdefault:),
// which the sound server holds. Opening one either fails as busy or, while the server has it
// suspended, takes the card away from every other app. Only the server's own PCMs are safe, so
// the defaults are used and the Hello says the match missed.
fn behind_sound_server(names: &[(String, String)]) -> bool {
    names.iter().any(|(_, id)| is_server_pcm(id))
}

fn is_server_pcm(id: &str) -> bool {
    matches!(id, "pipewire" | "pulse" | "default")
}

// Rank of a sample format we can convert from/to; lower is better.
fn format_rank(f: SampleFormat) -> Option<u8> {
    Some(match f {
        SampleFormat::F32 => 0,
        SampleFormat::I16 => 1,
        SampleFormat::I32 => 2,
        SampleFormat::F64 => 3,
        SampleFormat::U16 => 4,
        SampleFormat::I8 => 5,
        SampleFormat::U8 => 6,
        SampleFormat::U32 => 7,
        _ => return None,
    })
}

// The session rate natively if the device offers it (no resampling), else the device's default.
fn choose_config(dev: &cpal::Device, input: bool, rate: u32) -> Result<SupportedStreamConfig, String> {
    let default = if input { dev.default_input_config() } else { dev.default_output_config() }.map_err(|e| e.to_string())?;
    let ranges: Vec<_> = if input {
        dev.supported_input_configs().map(|r| r.collect()).unwrap_or_default()
    } else {
        dev.supported_output_configs().map(|r| r.collect()).unwrap_or_default()
    };
    if std::env::var_os("ORCA_VOICE_AUDIO_DEBUG").is_some() {
        eprintln!("{} {}: default {default:?}", if input { "input" } else { "output" }, dev);
        for r in &ranges {
            eprintln!("  {r:?}");
        }
    }
    // A device that can't say what it takes (ALSA's "default" in front of a sound server reports
    // all zeros) takes what it's given: ask for exactly the session format.
    if default.channels() == 0 && ranges.iter().all(|r| r.channels() == 0) {
        return Ok(SupportedStreamConfig::new(1, rate, cpal::SupportedBufferSize::Unknown, SampleFormat::F32));
    }
    let native = ranges
        .iter()
        .filter(|r| r.channels() > 0 && r.min_sample_rate() <= rate && rate <= r.max_sample_rate())
        .filter(|r| format_rank(r.sample_format()).is_some())
        .min_by_key(|r| (r.channels(), format_rank(r.sample_format())))
        .map(|r| r.with_sample_rate(rate));
    if let Some(c) = native {
        return Ok(c);
    }
    if format_rank(default.sample_format()).is_some() {
        return Ok(default);
    }
    // The default format is one we don't convert (24-bit packed): any range at its rate will do.
    ranges
        .iter()
        .filter(|r| r.channels() > 0 && format_rank(r.sample_format()).is_some())
        .min_by_key(|r| format_rank(r.sample_format()))
        .map(|r| {
            let sr = default.sample_rate().clamp(r.min_sample_rate(), r.max_sample_rate());
            r.with_sample_rate(sr)
        })
        .ok_or_else(|| "no supported sample format".to_string())
}

fn info_json(d: &cpal::Device, c: &SupportedStreamConfig, matched: bool) -> String {
    let (name, id) = describe(d);
    format!(
        "{{\"name\":{},\"id\":{},\"rate\":{},\"channels\":{},\"format\":{},\"matched\":{}}}",
        proto::json_str(&name),
        proto::json_str(&id),
        c.sample_rate(),
        c.channels(),
        proto::json_str(&format!("{:?}", c.sample_format())),
        matched
    )
}

fn build_input<T>(dev: &cpal::Device, cfg: StreamConfig, mut cap: Capturer, out: Out) -> Result<cpal::Stream, cpal::Error>
where
    T: SizedSample + Send + 'static,
    f32: FromSample<T>,
{
    let ch = cfg.channels.max(1) as usize;
    let mut mono: Vec<f32> = Vec::new();
    let err_out = out.clone();
    let mut first = true;
    dev.build_input_stream::<T, _, _>(
        cfg,
        move |data: &[T], info: &cpal::InputCallbackInfo| {
            let ts = info.timestamp();
            let delay = ts.callback.checked_duration_since(ts.capture).unwrap_or_default();
            if std::mem::take(&mut first) {
                let _ = out.send(proto::log(&format!(
                    "mic running: {} frames per callback, captured {} us before",
                    data.len() / ch,
                    delay.as_micros()
                )));
            }
            let captured = now_us() - delay.as_micros() as i64;
            mono.clear();
            for f in data.chunks(ch) {
                let s: f32 = f.iter().map(|&x| f32::from_sample(x)).sum();
                mono.push(s / ch as f32);
            }
            let now = now_us();
            for (t, pcm) in cap.push(&mono, captured) {
                let _ = out.send(proto::mic(t, now, &pcm));
            }
        },
        move |e| {
            let fatal = e.kind() == cpal::ErrorKind::DeviceNotAvailable;
            let _ = err_out.send(proto::error("input", &e.to_string(), fatal));
            if fatal {
                let _ = err_out.send(Vec::new());
            }
        },
        None,
    )
}

fn build_output<T>(
    dev: &cpal::Device,
    cfg: StreamConfig,
    player: Arc<Mutex<Player>>,
    out: Out,
    dead: Arc<AtomicBool>,
) -> Result<cpal::Stream, cpal::Error>
where
    T: SizedSample + FromSample<f32> + Send + 'static,
{
    let ch = cfg.channels.max(1) as usize;
    let mut mono: Vec<f32> = Vec::new();
    let err_out = out.clone();
    let mut first = true;
    dev.build_output_stream::<T, _, _>(
        cfg,
        move |data: &mut [T], info: &cpal::OutputCallbackInfo| {
            let ts = info.timestamp();
            let ahead = ts.playback.checked_duration_since(ts.callback).unwrap_or_default();
            if std::mem::take(&mut first) {
                let _ = out.send(proto::log(&format!(
                    "speaker running: {} frames per callback, heard {} us after",
                    data.len() / ch,
                    ahead.as_micros()
                )));
            }
            let now = now_us();
            let due = now + ahead.as_micros() as i64;
            mono.resize(data.len() / ch, 0.0);
            {
                let mut p = player.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(c) = p.fill(&mut mono, due) {
                    let _ = out.send(proto::consumed(now, c.due_us, c.first, c.count));
                }
            }
            for (f, &v) in data.chunks_mut(ch).zip(mono.iter()) {
                let s = T::from_sample(v);
                for x in f.iter_mut() {
                    *x = s;
                }
            }
        },
        move |e| {
            let gone = e.kind() == cpal::ErrorKind::DeviceNotAvailable;
            if gone {
                dead.store(true, Ordering::SeqCst);
            }
            let _ = err_out.send(proto::error("output", &e.to_string(), false));
        },
        None,
    )
}

macro_rules! dispatch {
    ($fmt:expr, $f:ident, $($arg:expr),*) => {
        match $fmt {
            SampleFormat::F32 => $f::<f32>($($arg),*),
            SampleFormat::I16 => $f::<i16>($($arg),*),
            SampleFormat::I32 => $f::<i32>($($arg),*),
            SampleFormat::F64 => $f::<f64>($($arg),*),
            SampleFormat::U16 => $f::<u16>($($arg),*),
            SampleFormat::I8 => $f::<i8>($($arg),*),
            SampleFormat::U8 => $f::<u8>($($arg),*),
            SampleFormat::U32 => $f::<u32>($($arg),*),
            other => Err(cpal::Error::with_message(cpal::ErrorKind::UnsupportedConfig, format!("sample format {other:?}"))),
        }
    };
}

// 10 ms device buffers where the device takes a size: hosts' defaults range from fine (WASAPI,
// CoreAudio) to absurd (ALSA's pipewire plugin defaults to 2^19 frames, a 20-second callback).
// `fixed: false` is the fallback for a device that refuses any size it is given.
fn stream_config(c: &SupportedStreamConfig, fixed: bool) -> StreamConfig {
    let want = std::env::var("ORCA_VOICE_AUDIO_PERIOD").ok().and_then(|v| v.parse().ok()).unwrap_or((c.sample_rate() / 100).max(64));
    let buffer_size = match (fixed, c.buffer_size()) {
        (false, _) => cpal::BufferSize::Default,
        (true, cpal::SupportedBufferSize::Range { min, max }) => cpal::BufferSize::Fixed(want.clamp(*min, *max)),
        (true, cpal::SupportedBufferSize::Unknown) => cpal::BufferSize::Fixed(want),
    };
    StreamConfig { channels: c.channels(), sample_rate: c.sample_rate(), buffer_size }
}

struct Output {
    dev: cpal::Device,
    cfg: SupportedStreamConfig,
    player: Arc<Mutex<Player>>,
    stream: Option<cpal::Stream>,
    dead: Arc<AtomicBool>,
    retry_at: Option<Instant>,
}

impl Output {
    // Opened on the first audio, not at start, so an idle session doesn't hold the speaker; kept
    // open after that, and reopened (at most once a second) if the device went away.
    fn ensure(&mut self, out: &Out) -> bool {
        if self.dead.swap(false, Ordering::SeqCst) {
            self.stream = None;
        }
        if self.stream.is_some() {
            return true;
        }
        if self.retry_at.is_some_and(|t| Instant::now() < t) {
            return false;
        }
        let build = |fixed: bool| {
            dispatch!(
                self.cfg.sample_format(),
                build_output,
                &self.dev,
                stream_config(&self.cfg, fixed),
                self.player.clone(),
                out.clone(),
                self.dead.clone()
            )
        };
        let built = build(true).or_else(|e| {
            let _ = out.send(proto::log(&format!("speaker: no 10 ms buffers ({e}); using the device default")));
            build(false)
        });
        match built.and_then(|s| s.play().map(|_| s)) {
            Ok(s) => {
                self.stream = Some(s);
                self.retry_at = None;
                true
            }
            Err(e) => {
                let _ = out.send(proto::error("output", &e.to_string(), false));
                self.retry_at = Some(Instant::now() + Duration::from_secs(1));
                false
            }
        }
    }
}

// On Linux the default host is PulseAudio (pipewire-pulse too) when it answers, for its device
// names. Its pure-Rust client can't parse every server's device list (pipewire-pulse reports
// HDMI sinks with passthrough encodings it doesn't know, and the whole listing fails), so a host
// that can't list its devices is swapped for ALSA, which reaches the same server through its
// default/pipewire PCMs, only without per-device names to match.
fn usable_host(log: impl Fn(&str)) -> cpal::Host {
    let host = cpal::default_host();
    #[cfg(target_os = "linux")]
    if host.id() != cpal::HostId::Alsa {
        if let Err(e) = host.input_devices().and_then(|_| host.output_devices()) {
            log(&format!("{} can't list devices ({e}); using ALSA", host.id().name()));
            if let Ok(alsa) = cpal::host_from_id(cpal::HostId::Alsa) {
                return alsa;
            }
        }
    }
    let _ = &log;
    host
}

fn run(a: &Args, out: Out) -> Result<(), String> {
    let host = usable_host(|m| {
        let _ = out.send(proto::log(m));
    });
    let (in_dev, in_matched) = pick(&host, true, &a.input)?;
    let out_needle = if a.output.is_empty() { &a.input } else { &a.output };
    let (out_dev, out_matched) = pick(&host, false, out_needle)?;
    let in_cfg = choose_config(&in_dev, true, a.rate)?;
    let out_cfg = choose_config(&out_dev, false, a.rate)?;

    let frame = (a.rate as usize * a.frame_ms as usize) / 1000;
    let build = |fixed: bool| {
        let cap = Capturer::new(in_cfg.sample_rate(), a.rate, frame);
        dispatch!(in_cfg.sample_format(), build_input, &in_dev, stream_config(&in_cfg, fixed), cap, out.clone())
    };
    let input = build(true)
        .or_else(|e| {
            let _ = out.send(proto::log(&format!("mic: no 10 ms buffers ({e}); using the device default")));
            build(false)
        })
        .map_err(|e| format!("can't open the microphone {}: {e}", in_dev))?;
    input.play().map_err(|e| format!("can't start the microphone: {e}"))?;

    let hello = format!(
        "{{\"v\":1,\"host\":{},\"input\":{},\"output\":{}}}",
        proto::json_str(host.id().name()),
        info_json(&in_dev, &in_cfg, in_matched),
        info_json(&out_dev, &out_cfg, out_matched)
    );
    let _ = out.send(proto::frame(b'H', hello.as_bytes()));

    let mut output = Output {
        player: Arc::new(Mutex::new(Player::new(a.rate, out_cfg.sample_rate()))),
        dev: out_dev,
        cfg: out_cfg,
        stream: None,
        dead: Arc::new(AtomicBool::new(false)),
        retry_at: None,
    };
    let stdin = io::stdin();
    let mut r = stdin.lock();
    loop {
        let msg = proto::read_frame(&mut r).map_err(|e| format!("stdin: {e}"))?;
        let Some((kind, payload)) = msg else { break };
        match kind {
            b'P' => {
                let pcm = proto::pcm_from_bytes(&payload);
                output.player.lock().unwrap_or_else(|e| e.into_inner()).push(&pcm);
                if !output.ensure(&out) {
                    // No speaker to play to: say so by dropping, or the worker would wait forever
                    // for these samples to be consumed.
                    let mut p = output.player.lock().unwrap_or_else(|e| e.into_inner());
                    let n = p.flush();
                    let _ = out.send(proto::dropped(now_us(), n));
                }
            }
            b'F' => {
                let mut p = output.player.lock().unwrap_or_else(|e| e.into_inner());
                let n = p.flush();
                let _ = out.send(proto::dropped(now_us(), n));
            }
            b'Q' => break,
            other => {
                let _ = out.send(proto::log(&format!("ignored message type {other}")));
            }
        }
    }
    drop(output);
    drop(input);
    Ok(())
}

fn list() -> Result<(), String> {
    let host = usable_host(|m| eprintln!("orca-voice-audio: {m}"));
    let def_in = host.default_input_device().map(|d| describe(&d).1);
    let def_out = host.default_output_device().map(|d| describe(&d).1);
    let mut items = Vec::new();
    for (input, devs) in [(true, host.input_devices()), (false, host.output_devices())] {
        for d in devs.map_err(|e| e.to_string())? {
            let (name, id) = describe(&d);
            let def = if input { def_in.as_deref() } else { def_out.as_deref() } == Some(id.as_str());
            items.push(format!(
                "{{\"direction\":\"{}\",\"name\":{},\"id\":{},\"default\":{}}}",
                if input { "input" } else { "output" },
                proto::json_str(&name),
                proto::json_str(&id),
                def
            ));
        }
    }
    println!("{{\"host\":{},\"devices\":[{}]}}", proto::json_str(host.id().name()), items.join(","));
    Ok(())
}

fn main() {
    START.get_or_init(Instant::now);
    let args = match parse_args() {
        Ok(a) => a,
        Err(e) => {
            eprintln!("orca-voice-audio: {e}");
            std::process::exit(2);
        }
    };
    let result = match args.cmd.as_str() {
        "version" => {
            println!("orca-voice-audio {} protocol 1", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        "list" => list(),
        "run" => {
            let out = spawn_writer();
            let r = run(&args, out.clone());
            if let Err(e) = &r {
                let _ = out.send(proto::error("fatal", e, true));
                let _ = out.send(Vec::new());
                // The writer exits the process once the error is out.
                std::thread::sleep(Duration::from_secs(5));
            }
            r
        }
        _ => Err("usage: orca-voice-audio run|list [--rate N] [--frame-ms N] [--input MATCH] [--output MATCH]".into()),
    };
    if let Err(e) = result {
        eprintln!("orca-voice-audio: {e}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn c(list: &[(&str, &str)]) -> Vec<(String, String)> {
        list.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect()
    }

    #[test]
    fn matching_is_a_case_insensitive_substring_of_name_or_id() {
        let devs = c(&[("Built-in Audio", "alsa_input.pci"), ("Arctis 7 Mono", "alsa_input.usb-SteelSeries_Arctis_7")]);
        assert_eq!(best_match(&devs, "arctis", true), Some(1));
        assert_eq!(best_match(&devs, "SteelSeries", true), Some(1));
        assert_eq!(best_match(&devs, "", true), None);
        assert_eq!(best_match(&devs, "hdmi", true), None);
    }

    #[test]
    fn raw_cards_are_not_matched_behind_a_sound_server() {
        let alsa = c(&[("PipeWire Sound Server", "pipewire"), ("Arctis 7+, USB Audio", "sysdefault:CARD=A7")]);
        assert!(behind_sound_server(&alsa));
        assert!(!behind_sound_server(&c(&[("Arctis 7+, USB Audio", "hw:CARD=2,DEV=0")])));
    }

    #[test]
    fn monitors_never_match_as_a_mic() {
        let devs = c(&[
            ("Monitor of Arctis 7 Analog Stereo", "alsa_output.usb-SteelSeries_Arctis_7.analog-stereo.monitor"),
            ("Arctis 7 Mono", "alsa_input.usb-SteelSeries_Arctis_7.mono-fallback"),
        ]);
        assert_eq!(best_match(&devs, "Arctis", true), Some(1));
        assert_eq!(best_match(&devs, "Arctis", false), Some(0));
        assert_eq!(best_match(&devs, "arctis_7.analog-stereo.monitor", true), Some(0));
    }
}
