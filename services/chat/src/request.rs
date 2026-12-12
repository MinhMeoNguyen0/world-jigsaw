//! Streaming, bounded parser for `POST /api/v1/chat/messages` bodies (the Java `ChatRequest`).
//!
//! The body is decoded strictly as UTF-8 into UTF-16 code units, the unit Java's reader yields,
//! so escapes, surrogate pairing and length limits behave as they did. Parsing stops at the first
//! invalid unit without reading the rest of the body.

use bytes::{Buf, Bytes};
use http_body::Body;
use http_body_util::BodyExt;

use crate::grapheme::GraphemeCounter;
use crate::{text, unicode};

pub const MAX_BODY_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatRequest {
    pub message_id: String,
    pub text: String,
}

#[derive(Debug, PartialEq, Eq)]
pub enum ReadError {
    /// More than `MAX_BODY_BYTES` bytes were needed.
    TooLarge,
    /// Malformed UTF-8, JSON, or chat text, or the body failed.
    Invalid,
}

type Result<T> = std::result::Result<T, ReadError>;

/// A source of body bytes, counted against the size limit as they are consumed.
struct ByteSource<B> {
    body: B,
    chunk: Bytes,
    count: usize,
    done: bool,
}

impl<B> ByteSource<B>
where
    B: Body + Unpin,
    B::Data: Buf,
{
    async fn next(&mut self) -> Result<Option<u8>> {
        loop {
            if let Some(&byte) = self.chunk.first() {
                self.chunk.advance(1);
                self.count += 1;
                if self.count > MAX_BODY_BYTES {
                    return Err(ReadError::TooLarge);
                }
                return Ok(Some(byte));
            }
            if self.done {
                return Ok(None);
            }
            match self.body.frame().await {
                None => self.done = true,
                Some(Err(_)) => return Err(ReadError::Invalid),
                Some(Ok(frame)) => {
                    if let Ok(mut data) = frame.into_data() {
                        self.chunk = data.copy_to_bytes(data.remaining());
                    }
                }
            }
        }
    }
}

/// Strict UTF-8 to UTF-16 code units, like Java's `InputStreamReader` with a reporting decoder.
struct Units<B> {
    bytes: ByteSource<B>,
    pending_low: Option<u16>,
}

impl<B> Units<B>
where
    B: Body + Unpin,
    B::Data: Buf,
{
    /// The next UTF-16 unit, or `None` at the end of the body.
    async fn read(&mut self) -> Result<Option<u16>> {
        if let Some(low) = self.pending_low.take() {
            return Ok(Some(low));
        }
        let Some(lead) = self.bytes.next().await? else {
            return Ok(None);
        };
        let (len, min, max, mut cp) = match lead {
            0x00..=0x7F => return Ok(Some(u16::from(lead))),
            0xC2..=0xDF => (2, 0x80, 0xBF, u32::from(lead & 0x1F)),
            0xE0 => (3, 0xA0, 0xBF, 0),
            0xE1..=0xEC | 0xEE..=0xEF => (3, 0x80, 0xBF, u32::from(lead & 0x0F)),
            0xED => (3, 0x80, 0x9F, 0x0D),
            0xF0 => (4, 0x90, 0xBF, 0),
            0xF1..=0xF3 => (4, 0x80, 0xBF, u32::from(lead & 0x07)),
            0xF4 => (4, 0x80, 0x8F, 0x04),
            _ => return Err(ReadError::Invalid),
        };
        for index in 1..len {
            let byte = self.bytes.next().await?.ok_or(ReadError::Invalid)?;
            let (low, high) = if index == 1 { (min, max) } else { (0x80, 0xBF) };
            if !(low..=high).contains(&byte) {
                return Err(ReadError::Invalid);
            }
            cp = (cp << 6) | u32::from(byte & 0x3F);
        }
        if cp >= 0x10000 {
            let value = cp - 0x10000;
            self.pending_low = Some(0xDC00 | (value & 0x3FF) as u16);
            Ok(Some(0xD800 | (value >> 10) as u16))
        } else {
            Ok(Some(cp as u16))
        }
    }
}

/// Reads and validates one chat request, consuming the body up to its end.
pub async fn read<B>(body: B, max_graphemes: usize) -> Result<ChatRequest>
where
    B: Body + Unpin,
    B::Data: Buf,
{
    let mut decoder = Decoder {
        input: Units {
            bytes: ByteSource {
                body,
                chunk: Bytes::new(),
                count: 0,
                done: false,
            },
            pending_low: None,
        },
        max_graphemes,
    };
    decoder.read().await
}

/// One decoded string character: `None` is the closing quote.
type Unit = Option<u16>;

struct Decoder<B> {
    input: Units<B>,
    max_graphemes: usize,
}

const fn is_high(unit: u16) -> bool {
    matches!(unit, 0xD800..=0xDBFF)
}

const fn is_low(unit: u16) -> bool {
    matches!(unit, 0xDC00..=0xDFFF)
}

impl<B> Decoder<B>
where
    B: Body + Unpin,
    B::Data: Buf,
{
    async fn read(&mut self) -> Result<ChatRequest> {
        self.expect(b'{').await?;
        let mut seen: Vec<String> = Vec::new();
        let mut id = None;
        let mut text = None;
        let mut schema = false;
        loop {
            let name = self.string(13).await?;
            let name = String::from_utf16(&name).map_err(|_| ReadError::Invalid)?;
            if !["schemaVersion", "messageId", "text"].contains(&name.as_str())
                || seen.contains(&name)
            {
                return Err(ReadError::Invalid);
            }
            seen.push(name.clone());
            self.expect(b':').await?;
            match name.as_str() {
                "schemaVersion" => {
                    self.expect(b'1').await?;
                    schema = true;
                }
                "messageId" => {
                    let value = self.string(36).await?;
                    let value = String::from_utf16(&value).map_err(|_| ReadError::Invalid)?;
                    if !crate::ids::canonical_uuid(&value) {
                        return Err(ReadError::Invalid);
                    }
                    id = Some(value);
                }
                _ => text = Some(self.text().await?),
            }
            match self.next().await? {
                Some(b'}') => break,
                Some(b',') => {}
                _ => return Err(ReadError::Invalid),
            }
        }
        // Same order as Java: a missing member is reported before the trailing bytes are read.
        let (Some(message_id), Some(text)) = (id, text) else {
            return Err(ReadError::Invalid);
        };
        if !schema || self.next().await?.is_some() {
            return Err(ReadError::Invalid);
        }
        Ok(ChatRequest { message_id, text })
    }

    async fn string(&mut self, max_length: usize) -> Result<Vec<u16>> {
        self.expect(b'"').await?;
        let mut value = Vec::new();
        while let Some(unit) = self.character().await? {
            if value.len() == max_length {
                return Err(ReadError::Invalid);
            }
            value.push(unit);
        }
        Ok(value)
    }

    async fn text(&mut self) -> Result<String> {
        self.expect(b'"').await?;
        let max = self.max_graphemes;
        let mut value = String::new();
        let mut spaces = String::new();
        let mut space_count = 0usize;
        let mut counter = GraphemeCounter::new();
        while let Some(unit) = self.character().await? {
            let cp = if is_high(unit) {
                match self.character().await? {
                    Some(low) if is_low(low) => {
                        0x10000 + ((u32::from(unit) - 0xD800) << 10) + (u32::from(low) - 0xDC00)
                    }
                    _ => return Err(ReadError::Invalid),
                }
            } else if is_low(unit) {
                return Err(ReadError::Invalid);
            } else {
                u32::from(unit)
            };
            if unicode::control(cp) {
                return Err(ReadError::Invalid);
            }
            let ch = char::from_u32(cp).ok_or(ReadError::Invalid)?;
            if unicode::white_space(cp) {
                if !value.is_empty() && space_count <= max {
                    space_count += 1;
                    if space_count <= max {
                        spaces.push(ch);
                    }
                }
                continue;
            }
            if space_count > max {
                return Err(ReadError::Invalid);
            }
            for pending in spaces.chars() {
                if counter.add(pending as u32) > max {
                    return Err(ReadError::Invalid);
                }
            }
            if counter.add(cp) > max {
                return Err(ReadError::Invalid);
            }
            value.push_str(&spaces);
            spaces.clear();
            space_count = 0;
            value.push(ch);
        }
        text::normalize_with(&value, max).ok_or(ReadError::Invalid)
    }

    /// One string unit; `None` for the closing quote.
    async fn character(&mut self) -> Result<Unit> {
        let unit = self.input.read().await?.ok_or(ReadError::Invalid)?;
        if unit == u16::from(b'"') {
            return Ok(None);
        }
        if unit < 0x20 {
            return Err(ReadError::Invalid);
        }
        if unit != u16::from(b'\\') {
            return Ok(Some(unit));
        }
        let escaped = self.input.read().await?.ok_or(ReadError::Invalid)?;
        let value = match u8::try_from(escaped).map_err(|_| ReadError::Invalid)? {
            b'"' => u16::from(b'"'),
            b'\\' => u16::from(b'\\'),
            b'/' => u16::from(b'/'),
            b'b' => 0x08,
            b'f' => 0x0C,
            b'n' => u16::from(b'\n'),
            b'r' => u16::from(b'\r'),
            b't' => u16::from(b'\t'),
            b'u' => self.hex().await?,
            _ => return Err(ReadError::Invalid),
        };
        Ok(Some(value))
    }

    async fn hex(&mut self) -> Result<u16> {
        let mut value = 0u16;
        for _ in 0..4 {
            let unit = self.input.read().await?.ok_or(ReadError::Invalid)?;
            let digit = char::from_u32(u32::from(unit))
                .and_then(|ch| ch.to_digit(16))
                .ok_or(ReadError::Invalid)?;
            value = value * 16 + digit as u16;
        }
        Ok(value)
    }

    async fn expect(&mut self, expected: u8) -> Result<()> {
        if self.next().await? == Some(expected) {
            Ok(())
        } else {
            Err(ReadError::Invalid)
        }
    }

    /// The next non-whitespace unit as a byte, or `None` at the end. Units above ASCII are
    /// reported as an impossible byte so they never match a structural character.
    async fn next(&mut self) -> Result<Option<u8>> {
        loop {
            match self.input.read().await? {
                None => return Ok(None),
                Some(0x20 | 0x09 | 0x0D | 0x0A) => {}
                Some(unit) => return Ok(Some(u8::try_from(unit).unwrap_or(0xFF))),
            }
        }
    }
}
