/**
 * Utilitas Kompresi Gambar Otomatis Berbasis Canvas HTML5
 * Mengecilkan dimensi dan mengompres gambar sebelum diunggah.
 * Hasil gambar ditargetkan maksimal 1,5 MB; dokumen seperti PDF tetap utuh.
 */

export function formatBytes(bytes, decimals = 1) {
  if (!bytes || bytes === 0) return '0 B';
  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
}

export function compressImage(file, options = {}) {
  const {
    maxWidth = 1600,
    maxHeight = 1600,
    quality = 0.78,
    maxSizeBytes = 1.5 * 1024 * 1024,
  } = options;

  return new Promise((resolve, reject) => {
    const originalSize = file?.size || 0;
    const unchanged = (width = 0, height = 0) => resolve({
      file,
      originalSize,
      compressedSize: originalSize,
      ratio: 0,
      previewUrl: file ? URL.createObjectURL(file) : '',
      width,
      height,
      wasCompressed: false,
    });

    // Dokumen (mis. PDF) tidak diubah. Hanya gambar yang dikompres.
    if (!file || !String(file.type || '').startsWith('image/')) {
      unchanged();
      return;
    }

    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Gagal membaca gambar untuk kompresi.'));
    reader.onload = (event) => {
      const img = new Image();
      img.onerror = () => reject(new Error('Format gambar tidak dapat diproses untuk kompresi.'));
      img.onload = async () => {
        const originalWidth = img.naturalWidth || img.width;
        const originalHeight = img.naturalHeight || img.height;
        const scale = Math.min(1, maxWidth / originalWidth, maxHeight / originalHeight);
        let width = Math.max(1, Math.round(originalWidth * scale));
        let height = Math.max(1, Math.round(originalHeight * scale));
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          reject(new Error('Fitur kompresi gambar tidak tersedia di browser ini.'));
          return;
        }

        const encode = (targetQuality) => new Promise((done) => {
          canvas.toBlob(done, 'image/jpeg', targetQuality);
        });

        try {
          let blob = null;
          let currentQuality = quality;
          for (let attempt = 0; attempt < 8; attempt += 1) {
            canvas.width = width;
            canvas.height = height;
            ctx.fillStyle = '#FFFFFF';
            ctx.fillRect(0, 0, width, height);
            ctx.drawImage(img, 0, 0, width, height);
            blob = await encode(currentQuality);
            if (!blob) throw new Error('Browser tidak dapat membuat hasil kompresi.');
            if (blob.size <= maxSizeBytes && blob.size < originalSize) break;

            if (currentQuality > 0.48) currentQuality = Math.max(0.48, currentQuality - 0.1);
            else {
              width = Math.max(1, Math.round(width * 0.82));
              height = Math.max(1, Math.round(height * 0.82));
            }
          }

          // Jangan mengganti gambar jika hasil konversi malah lebih besar.
          if (blob.size > maxSizeBytes) {
            reject(new Error('Ukuran foto masih terlalu besar setelah dikompres.'));
            return;
          }
          if (blob.size >= originalSize) {
            if (originalSize <= maxSizeBytes && originalWidth <= maxWidth && originalHeight <= maxHeight) {
              unchanged(originalWidth, originalHeight);
            } else {
              reject(new Error('Foto tidak dapat diperkecil dengan aman.'));
            }
            return;
          }

          const cleanName = `${file.name.replace(/\.[^/.]+$/, '')}.jpg`;
          const compressedFile = new File([blob], cleanName, {
            type: 'image/jpeg',
            lastModified: Date.now(),
          });
          const ratio = originalSize > 0 ? ((originalSize - blob.size) / originalSize) * 100 : 0;
          resolve({
            file: compressedFile,
            originalSize,
            compressedSize: blob.size,
            ratio: Number(ratio.toFixed(1)),
            previewUrl: URL.createObjectURL(blob),
            width,
            height,
            wasCompressed: true,
          });
        } catch {
          reject(new Error('Gagal mengompres gambar.'));
        }
      };
      img.src = event.target.result;
    };
    reader.readAsDataURL(file);
  });
}

/**
 * Konversi File / Blob menjadi Data URL (Base64)
 */
export function fileToDataUrl(fileOrBlob) {
  return new Promise((resolve, reject) => {
    if (!fileOrBlob) {
      resolve('');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = (err) => reject(err);
    reader.readAsDataURL(fileOrBlob);
  });
}


