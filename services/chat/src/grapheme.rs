//! Incremental extended grapheme cluster counter (Unicode 15.1, UAX #29).
//!
//! A line-for-line port of the Java service's `GraphemeCounter`: code points arrive one at a
//! time and `add` returns the number of clusters started so far.

use crate::unicode::{self, Gcb};

#[derive(Default)]
pub struct GraphemeCounter {
    previous: Option<Gcb>,
    regional_parity: u8,
    emoji: u8,
    conjunct: u8,
    count: usize,
}

impl GraphemeCounter {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn add(&mut self, cp: u32) -> usize {
        let current = unicode::grapheme_cluster_break(cp);
        let pictographic = unicode::extended_pictographic(cp);
        let consonant = unicode::linking_consonant(cp);
        let virama = unicode::linking_virama(cp);
        let breaks = match self.previous {
            None => true,
            Some(previous) => self.boundary(previous, current, pictographic, consonant),
        };
        if breaks {
            self.count += 1;
        }

        self.regional_parity = if current == Gcb::RegionalIndicator {
            1 - self.regional_parity
        } else {
            0
        };
        if pictographic {
            self.emoji = 1;
        } else if current == Gcb::Zwj {
            self.emoji = if self.emoji == 1 { 2 } else { 0 };
        } else if current != Gcb::Extend || self.emoji != 1 {
            self.emoji = 0;
        }
        if consonant {
            self.conjunct = 1;
        } else if self.conjunct != 0 && virama {
            self.conjunct = 2;
        } else if current != Gcb::Zwj && !(current == Gcb::Extend && unicode::combining(cp)) {
            self.conjunct = 0;
        }
        self.previous = Some(current);
        self.count
    }

    fn boundary(&self, previous: Gcb, current: Gcb, pictographic: bool, consonant: bool) -> bool {
        use Gcb::*;
        if previous == Cr && current == Lf {
            return false;
        }
        if control(previous) || control(current) {
            return true;
        }
        if previous == L && matches!(current, L | V | Lv | Lvt) {
            return false;
        }
        if matches!(previous, Lv | V) && matches!(current, V | T) {
            return false;
        }
        if matches!(previous, Lvt | T) && current == T {
            return false;
        }
        if matches!(current, Extend | Zwj | SpacingMark) || previous == Prepend {
            return false;
        }
        if self.conjunct == 2 && consonant {
            return false;
        }
        if self.emoji == 2 && pictographic {
            return false;
        }
        previous != RegionalIndicator || current != RegionalIndicator || self.regional_parity == 0
    }
}

fn control(property: Gcb) -> bool {
    matches!(property, Gcb::Control | Gcb::Cr | Gcb::Lf)
}

/// Number of extended grapheme clusters in `text`.
pub fn count(text: &str) -> usize {
    let mut counter = GraphemeCounter::new();
    let mut total = 0;
    for ch in text.chars() {
        total = counter.add(ch as u32);
    }
    total
}
