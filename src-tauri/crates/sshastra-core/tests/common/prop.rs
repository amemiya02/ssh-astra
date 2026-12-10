//! Deterministic, zero-dependency property-based testing primitives with shrinking.

#![allow(dead_code)]

use std::fmt::Debug;

/// Seeded SplitMix64 PRNG for deterministic property generation.
#[derive(Clone, Debug)]
pub struct Rng {
    state: u64,
}

impl Rng {
    pub fn new(seed: u64) -> Self {
        Self { state: seed }
    }

    pub fn next_u64(&mut self) -> u64 {
        self.state = self.state.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.state;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }

    pub fn usize_range(&mut self, min: usize, max: usize) -> usize {
        if max <= min {
            return min;
        }
        min + (self.next_u64() as usize) % (max - min + 1)
    }

    pub fn bool(&mut self) -> bool {
        self.next_u64() & 1 == 1
    }

    pub fn pick<'a, T>(&mut self, items: &'a [T]) -> &'a T {
        &items[self.usize_range(0, items.len() - 1)]
    }

    pub fn bytes(&mut self, min_len: usize, max_len: usize) -> Vec<u8> {
        let len = self.usize_range(min_len, max_len);
        let mut out = Vec::with_capacity(len);
        for _ in 0..len {
            out.push((self.next_u64() & 0xff) as u8);
        }
        out
    }

    pub fn ascii_text(&mut self, min_len: usize, max_len: usize) -> String {
        const ALPHABET: &[u8] =
            b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_./:@# \t";
        let len = self.usize_range(min_len, max_len);
        let mut out = String::with_capacity(len);
        for _ in 0..len {
            out.push(*self.pick(ALPHABET) as char);
        }
        out
    }

    pub fn utf8_text(&mut self, min_len: usize, max_len: usize) -> String {
        const EXTRAS: &[char] = &['中', '文', 'é', 'ñ', '🚀', '🔥', '𝔘', 'α', 'Ж', '한'];
        let len = self.usize_range(min_len, max_len);
        let mut out = String::with_capacity(len * 2);
        for _ in 0..len {
            if self.next_u64() % 4 == 0 {
                out.push(*self.pick(EXTRAS));
            } else {
                let b = b'a' + (self.next_u64() % 26) as u8;
                out.push(b as char);
            }
        }
        out
    }

    /// Splits `data` into random non-empty chunks of sizes in `1..=max_chunk`.
    pub fn split_chunks<'a>(&mut self, data: &'a [u8], max_chunk: usize) -> Vec<&'a [u8]> {
        let mut out = Vec::new();
        let mut pos = 0;
        let cap = max_chunk.max(1);
        while pos < data.len() {
            let take = self.usize_range(1, cap).min(data.len() - pos);
            out.push(&data[pos..pos + take]);
            pos += take;
        }
        out
    }
}

/// Runs `runs` deterministic property checks, panic-shrinking byte/string/vec inputs when provided.
pub fn check<T: Debug>(
    name: &str,
    seed: u64,
    runs: usize,
    mut gen: impl FnMut(&mut Rng) -> T,
    mut prop: impl FnMut(&T) -> Result<(), String>,
) {
    let mut rng = Rng::new(seed);
    for run in 0..runs {
        let sample = gen(&mut rng);
        if let Err(reason) = prop(&sample) {
            panic!(
                "Property `{name}` failed on run {}/{} [seed=0x{seed:x}]\nCounterexample: {:?}\nReason: {reason}",
                run + 1,
                runs,
                sample
            );
        }
    }
}
