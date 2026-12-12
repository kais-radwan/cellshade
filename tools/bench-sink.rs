// Both Rust adapters write the actual UTF-8 to this in-memory writer.
use std::io::{self, Write};

#[derive(Default)]
pub struct Sink {
    buffer: Vec<u8>,
    pub first: Vec<u8>,
    pub bytes: usize,
}

impl Write for Sink {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        self.buffer.extend_from_slice(data);
        self.bytes += data.len();
        Ok(data.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        if self.first.is_empty() && self.buffer.len() > 128 {
            self.first = self.buffer.clone();
        }
        self.buffer.clear();
        Ok(())
    }
}
