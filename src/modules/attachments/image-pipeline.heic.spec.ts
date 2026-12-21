import heicConvert from 'heic-convert';
import heicDecode from 'heic-decode';
import { processImage, UnreadableImageError } from './image-pipeline';

jest.mock('heic-convert', () => jest.fn());
jest.mock('heic-decode', () => ({ all: jest.fn() }));

// Spec 0017, AC-6: the pixel cap holds for HEIC before anything is decoded.

it('refuses a HEIC declaring more than 40 MP without converting it', async () => {
  const images = Object.assign([{ width: 20_000, height: 20_000 }], {
    dispose: jest.fn(),
  });
  jest.mocked(heicDecode.all).mockResolvedValue(images);

  await expect(
    processImage(Buffer.from('heic'), 'image/heic'),
  ).rejects.toBeInstanceOf(UnreadableImageError);

  expect(heicConvert).not.toHaveBeenCalled();
  expect(images.dispose).toHaveBeenCalled();
});
