const smallJpegBase64 =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCACAAIADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFgEBAQEAAAAAAAAAAAAAAAAAAAQG/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AmwGtVAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/9k=';

export const smallJpegAvatar = `data:image/jpeg;base64,${smallJpegBase64}`;

// The same 128x128 JPEG with a valid COM segment, at the data URL length boundary.
const jpeg = Buffer.from(smallJpegBase64, 'base64');
const segments = Buffer.alloc(49_134);
jpeg.copy(segments, 0, 0, 2);
segments.writeUInt16BE(0xfffe, 2);
segments.writeUInt16BE(segments.length - jpeg.length - 2, 4);
segments.fill(0x61, 6, segments.length - jpeg.length + 2);
jpeg.copy(segments, segments.length - jpeg.length + 2, 2);
export const largeJpegAvatar = `data:image/jpeg;base64,${segments.toString('base64')}`;
