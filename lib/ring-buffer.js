const RING_BUFFER_SIZE = 8192; // ~8KB of recent output per session

/**
 * Circular buffer storing the last N bytes of PTY output.
 */
class RingBuffer {
  constructor(capacity = RING_BUFFER_SIZE) {
    this.buf = Buffer.alloc(capacity);
    this.capacity = capacity;
    this.length = 0;
    this.writePos = 0;
  }

  push(data) {
    const bytes = Buffer.from(data, 'utf8');
    if (bytes.length >= this.capacity) {
      // Data larger than buffer — just keep the tail
      bytes.copy(this.buf, 0, bytes.length - this.capacity);
      this.writePos = 0;
      this.length = this.capacity;
    } else {
      const spaceAtEnd = this.capacity - this.writePos;
      if (bytes.length <= spaceAtEnd) {
        bytes.copy(this.buf, this.writePos);
      } else {
        bytes.copy(this.buf, this.writePos, 0, spaceAtEnd);
        bytes.copy(this.buf, 0, spaceAtEnd);
      }
      this.writePos = (this.writePos + bytes.length) % this.capacity;
      this.length = Math.min(this.length + bytes.length, this.capacity);
    }
  }

  toString() {
    if (this.length === 0) return '';
    if (this.length < this.capacity) {
      return this.buf.toString('utf8', 0, this.length);
    }
    // Buffer has wrapped — read from writePos to end, then start to writePos
    const tail = this.buf.toString('utf8', this.writePos, this.capacity);
    const head = this.buf.toString('utf8', 0, this.writePos);
    return tail + head;
  }
}

module.exports = { RingBuffer, RING_BUFFER_SIZE };
