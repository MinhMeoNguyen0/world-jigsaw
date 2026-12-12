//! Unicode 15.1 character properties used by grapheme counting and text validation.
//!
//! The tables are generated from the committed UCD 15.1.0 files (`tools/gen-unicode-tables.py`),
//! the version ICU4J 74.2 carried in the former Java service.

mod tables;

/// Grapheme_Cluster_Break property values (UAX #29).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Gcb {
    Other,
    Cr,
    Lf,
    Control,
    Extend,
    Zwj,
    RegionalIndicator,
    Prepend,
    SpacingMark,
    L,
    V,
    T,
    Lv,
    Lvt,
}

fn lookup<T: Copy>(table: &[(u32, u32, T)], cp: u32) -> Option<T> {
    table
        .binary_search_by(|&(start, end, _)| {
            if end < cp {
                std::cmp::Ordering::Less
            } else if start > cp {
                std::cmp::Ordering::Greater
            } else {
                std::cmp::Ordering::Equal
            }
        })
        .ok()
        .map(|index| table[index].2)
}

fn contains(table: &[(u32, u32)], cp: u32) -> bool {
    table
        .binary_search_by(|&(start, end)| {
            if end < cp {
                std::cmp::Ordering::Less
            } else if start > cp {
                std::cmp::Ordering::Greater
            } else {
                std::cmp::Ordering::Equal
            }
        })
        .is_ok()
}

pub fn grapheme_cluster_break(cp: u32) -> Gcb {
    lookup(tables::GCB, cp).unwrap_or(Gcb::Other)
}

pub fn extended_pictographic(cp: u32) -> bool {
    contains(tables::EXTENDED_PICTOGRAPHIC, cp)
}

/// Indic_Syllabic_Category=Consonant in the six scripts the grapheme counter links.
pub fn linking_consonant(cp: u32) -> bool {
    contains(tables::LINKING_CONSONANT, cp)
}

/// Indic_Syllabic_Category=Virama in the six scripts the grapheme counter links.
pub fn linking_virama(cp: u32) -> bool {
    contains(tables::LINKING_VIRAMA, cp)
}

/// Canonical_Combining_Class is not zero.
pub fn combining(cp: u32) -> bool {
    contains(tables::NONZERO_COMBINING_CLASS, cp)
}

pub fn white_space(cp: u32) -> bool {
    contains(tables::WHITE_SPACE, cp)
}

/// General_Category=Control (Cc). This set is immutable under the Unicode stability policy.
pub fn control(cp: u32) -> bool {
    cp <= 0x1F || (0x7F..=0x9F).contains(&cp)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spot_checks_against_unicode_15_1() {
        assert_eq!(grapheme_cluster_break('\r' as u32), Gcb::Cr);
        assert_eq!(grapheme_cluster_break(0x200D), Gcb::Zwj);
        assert_eq!(grapheme_cluster_break(0x1F1FA), Gcb::RegionalIndicator);
        assert_eq!(grapheme_cluster_break(0xAC00), Gcb::Lv);
        assert_eq!(grapheme_cluster_break('a' as u32), Gcb::Other);
        assert!(extended_pictographic(0x1F469));
        assert!(linking_consonant(0x0915));
        assert!(!linking_consonant(0x0E01));
        assert!(linking_virama(0x094D));
        assert!(combining(0x0301));
        assert!(!combining('a' as u32));
        assert!(white_space(0x2003));
        assert!(!white_space(0x200B));
        assert!(control(0x85));
        assert!(!control(0xA0));
    }
}
