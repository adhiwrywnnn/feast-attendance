import createQrCode from 'virtual:feast-legacy-qrcode';
import type { AuthProfile } from '../auth/authModel';

export interface SelfieCoordinates {
  lat: number;
  lng: number;
}

export function readImageFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => typeof reader.result === 'string'
      ? resolve(reader.result)
      : reject(new Error('Gagal membaca file foto.'));
    reader.onerror = () => reject(new Error('Gagal membaca file foto.'));
    reader.readAsDataURL(file);
  });
}

function loadImage(source: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('Format foto kamera ini tidak didukung browser (HEIC/AVIF). Ubah format kamera ke JPEG lalu coba lagi.'));
    image.src = source;
  });
}

function dateLabel(date: Date): string {
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
  return `${date.getDate()} ${months[date.getMonth()]} ${date.getFullYear()}`;
}

export async function processSelfieImage(
  rawDataUri: string,
  profile: AuthProfile,
  coordinates: SelfieCoordinates,
  qrText?: string,
): Promise<string> {
  const image = await loadImage(rawDataUri);
  if (!image.width || !image.height) throw new Error('Foto kamera tidak terbaca. Ambil ulang foto Anda.');

  const targetWidth = 800;
  const targetHeight = 600;
  const scale = Math.max(targetWidth / image.width, targetHeight / image.height);
  const sourceWidth = Math.min(image.width, targetWidth / scale);
  const sourceHeight = Math.min(image.height, targetHeight / scale);
  const sourceX = (image.width - sourceWidth) / 2;
  const sourceY = (image.height - sourceHeight) / 2;
  const barHeight = 120;
  const canvas = document.createElement('canvas');
  canvas.width = targetWidth;
  canvas.height = targetHeight + barHeight;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Browser tidak dapat memproses foto.');

  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, sourceX, sourceY, sourceWidth, sourceHeight, 0, 0, targetWidth, targetHeight);
  context.fillStyle = '#2F5D50';
  context.fillRect(0, targetHeight, targetWidth, barHeight);

  const now = new Date();
  const name = (profile.fullName || profile.username || 'Pegawai').toUpperCase()
    + (profile.employeeId ? ` (${profile.employeeId})` : '');
  const latLng = `lat : ${coordinates.lat.toFixed(7)}, lng : ${coordinates.lng.toFixed(7)}`;
  let caption = 'Photo taken by Feast Attendance System';
  const textX = 122;
  const textWidth = targetWidth - textX - 14;
  context.textBaseline = 'alphabetic';
  context.font = '500 12.5px sans-serif';
  if (context.measureText(caption).width > textWidth) caption = 'Photo taken by Feast Att System';
  if (context.measureText(caption).width > textWidth) caption = 'Photo taken by Feast';

  const firstLineHeight = 21;
  const secondLineHeight = 18;
  const thirdLineHeight = 18;
  const blockHeight = firstLineHeight + secondLineHeight + thirdLineHeight + 18;
  const textTop = targetHeight + Math.max(8, (barHeight - blockHeight) / 2);
  context.fillStyle = '#ffffff';
  context.font = '700 15px sans-serif';
  context.fillText(name, textX, textTop + 14);
  context.font = '500 12.5px sans-serif';
  context.fillText(`${dateLabel(now)} · ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`, textX, textTop + firstLineHeight + 13);
  context.fillText(latLng, textX, textTop + firstLineHeight + secondLineHeight + 13);
  context.fillText(caption, textX, textTop + firstLineHeight + secondLineHeight + thirdLineHeight + 13);

  if (qrText) {
    try {
      const qr = createQrCode(0, 'L');
      qr.addData(String(qrText));
      qr.make();
      const moduleCount = qr.getModuleCount();
      const moduleSize = 96 / moduleCount;
      const qrLeft = 12;
      const qrTop = targetHeight + (barHeight - 96) / 2;
      context.fillStyle = '#ffffff';
      context.fillRect(qrLeft - 4, qrTop - 4, 104, 104);
      context.fillStyle = '#000000';
      for (let row = 0; row < moduleCount; row += 1) {
        for (let column = 0; column < moduleCount; column += 1) {
          if (qr.isDark(row, column)) {
            context.fillRect(
              Math.round(qrLeft + column * moduleSize),
              Math.round(qrTop + row * moduleSize),
              Math.ceil(moduleSize),
              Math.ceil(moduleSize),
            );
          }
        }
      }
    } catch {
      // Keep the identifying text on the evidence image if QR rendering fails.
    }
  }

  const jpeg = canvas.toDataURL('image/jpeg', 0.85);
  if (jpeg && jpeg.length >= 64) return jpeg;
  const png = canvas.toDataURL('image/png');
  if (png && png.length >= 64) return png;
  throw new Error('Gagal mengkonversi foto. Ambil ulang foto Anda.');
}
