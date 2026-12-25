export const avatarImageTypes = 'image/jpeg,image/png,image/webp';

export async function prepareAvatar(file: File, maxDataUrlLength = Infinity) {
  if (file.size > 8 * 1024 * 1024 || !avatarImageTypes.split(',').includes(file.type)) {
    throw new Error('请选择 8 MB 以内的 JPG、PNG 或 WebP 图片。');
  }
  const image = await createImageBitmap(file).catch(() => {
    throw new Error('无法读取这张图片。');
  });
  try {
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    if (!context) throw new Error('无法处理这张图片。');
    const edge = Math.min(image.width, image.height);
    for (let size = 128; size >= 16; size /= 2) {
      canvas.width = canvas.height = size;
      context.fillStyle = '#fff';
      context.fillRect(0, 0, size, size);
      context.drawImage(
        image,
        (image.width - edge) / 2,
        (image.height - edge) / 2,
        edge,
        edge,
        0,
        0,
        size,
        size,
      );
      for (const quality of [0.85, 0.55, 0.3]) {
        const url = canvas.toDataURL('image/jpeg', quality);
        if (url.length <= maxDataUrlLength) return url;
      }
    }
    throw new Error('头像压缩后仍无法保存。请缩短 Bot 设置中的文字，或移除头像后再保存。');
  } finally {
    image.close();
  }
}
