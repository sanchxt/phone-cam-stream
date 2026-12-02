#include "frame.h"

namespace pcs
{
	namespace
	{
		struct Plane
		{
			const uint8_t* data;
			int width;
			int height;
			int stride;
			int step;
		};

		struct Rect
		{
			double x, y, w, h;
		};

		void Fill(uint8_t* dst, int pitch, int width, int height)
		{
			for (int y = 0; y < height; y++)
				memset(dst + (size_t)y * pitch, 16, width);
			uint8_t* uv = dst + (size_t)pitch * height;
			for (int y = 0; y < height / 2; y++)
				memset(uv + (size_t)y * pitch, 128, width);
		}

		// dst points at the first sample of the output rectangle; dstStep is 1 for luma, 2 for interleaved chroma.
		void ScalePlane(const Plane& src, const Rect& crop, uint8_t* dst, int dstStride, int dstStep, int dw, int dh, bool mirror)
		{
			if (dw <= 0 || dh <= 0 || src.width <= 0 || src.height <= 0)
				return;

			const bool identity = !mirror && crop.x == 0 && crop.y == 0 && (int)crop.w == dw && (int)crop.h == dh && src.width == dw && src.height == dh;
			if (identity)
			{
				for (int y = 0; y < dh; y++)
				{
					const uint8_t* s = src.data + (size_t)y * src.stride;
					uint8_t* d = dst + (size_t)y * dstStride;
					if (src.step == 1 && dstStep == 1)
					{
						memcpy(d, s, dw);
					}
					else
					{
						for (int x = 0; x < dw; x++)
							d[(size_t)x * dstStep] = s[(size_t)x * src.step];
					}
				}
				return;
			}

			struct Tap { int a, b, f; };
			std::vector<Tap> taps(dw);
			const double sx = crop.w / dw;
			for (int x = 0; x < dw; x++)
			{
				double p = crop.x + (x + 0.5) * sx - 0.5;
				p = std::clamp(p, 0.0, (double)(src.width - 1));
				int a = (int)p;
				int b = std::min(a + 1, src.width - 1);
				taps[mirror ? dw - 1 - x : x] = { a * src.step, b * src.step, (int)((p - a) * 256) };
			}

			const double sy = crop.h / dh;
			for (int y = 0; y < dh; y++)
			{
				double p = crop.y + (y + 0.5) * sy - 0.5;
				p = std::clamp(p, 0.0, (double)(src.height - 1));
				int a = (int)p;
				int b = std::min(a + 1, src.height - 1);
				int fy = (int)((p - a) * 256);
				const uint8_t* r0 = src.data + (size_t)a * src.stride;
				const uint8_t* r1 = src.data + (size_t)b * src.stride;
				uint8_t* d = dst + (size_t)y * dstStride;
				for (int x = 0; x < dw; x++)
				{
					const Tap& t = taps[x];
					int top = r0[t.a] * (256 - t.f) + r0[t.b] * t.f;
					int bottom = r1[t.a] * (256 - t.f) + r1[t.b] * t.f;
					d[(size_t)x * dstStep] = (uint8_t)((top * (256 - fy) + bottom * fy + 32768) >> 16);
				}
			}
		}
	}

	namespace
	{
		void RotatePlane(const Plane& src, uint8_t* dst, int turns)
		{
			const int w = src.width;
			const int h = src.height;
			if (turns == 2)
			{
				for (int y = 0; y < h; y++)
				{
					const uint8_t* s = src.data + (size_t)(h - 1 - y) * src.stride + (size_t)(w - 1) * src.step;
					uint8_t* d = dst + (size_t)y * w;
					for (int x = 0; x < w; x++, s -= src.step)
						d[x] = *s;
				}
				return;
			}

			// Output is h wide and w tall. Walk the source row by row so reads stay sequential.
			for (int y = 0; y < h; y++)
			{
				const uint8_t* s = src.data + (size_t)y * src.stride;
				if (turns == 1)
				{
					uint8_t* d = dst + (h - 1 - y);
					for (int x = 0; x < w; x++, s += src.step, d += h)
						*d = *s;
				}
				else
				{
					uint8_t* d = dst + (size_t)(w - 1) * h + y;
					for (int x = 0; x < w; x++, s += src.step, d -= h)
						*d = *s;
				}
			}
		}

		void Rotate(const Frame& in, Frame& out, int turns)
		{
			const int w = (int)in.width;
			const int h = (int)in.height;
			const int cw = (w + 1) / 2;
			const int ch = (h + 1) / 2;
			const bool swap = turns != 2;
			const uint8_t* base = in.data.data();

			out.flags = in.flags;
			out.format = kFormatI420;
			out.width = swap ? h : w;
			out.height = swap ? w : h;
			out.data.resize(FrameSize(out.width, out.height));

			Plane luma = { base, w, h, w, 1 };
			Plane u, v;
			if (in.format == kFormatI420)
			{
				u = { base + (size_t)w * h, cw, ch, cw, 1 };
				v = { base + (size_t)w * h + (size_t)cw * ch, cw, ch, cw, 1 };
			}
			else
			{
				u = { base + (size_t)w * h, cw, ch, cw * 2, 2 };
				v = { base + (size_t)w * h + 1, cw, ch, cw * 2, 2 };
			}

			uint8_t* dst = out.data.data();
			RotatePlane(luma, dst, turns);
			RotatePlane(u, dst + (size_t)w * h, turns);
			RotatePlane(v, dst + (size_t)w * h + (size_t)cw * ch, turns);
		}
	}

	void RenderNV12(const Frame* frame, uint8_t* dst, int pitch, int width, int height)
	{
		thread_local Frame rotated;
		if (frame && frame->width && frame->height && frame->data.size() >= FrameSize(frame->width, frame->height))
		{
			const int turns = (frame->flags >> kRotationShift) & 3;
			if (turns)
			{
				Rotate(*frame, rotated, turns);
				frame = &rotated;
			}
		}

		if (!frame || !frame->width || !frame->height || frame->data.size() < FrameSize(frame->width, frame->height))
		{
			Fill(dst, pitch, width, height);
			return;
		}

		const int sw = (int)frame->width;
		const int sh = (int)frame->height;
		const int cw = (sw + 1) / 2;
		const int ch = (sh + 1) / 2;
		const bool mirror = (frame->flags & kFlagMirror) != 0;
		const bool fill = (frame->flags & kFlagFill) != 0;

		Rect crop = { 0, 0, (double)sw, (double)sh };
		int ox = 0, oy = 0, ow = width, oh = height;
		const double scaleX = (double)width / sw;
		const double scaleY = (double)height / sh;
		if (fill)
		{
			const double scale = std::max(scaleX, scaleY);
			crop.w = width / scale;
			crop.h = height / scale;
			crop.x = (sw - crop.w) / 2;
			crop.y = (sh - crop.h) / 2;
		}
		else if (scaleX != scaleY)
		{
			const double scale = std::min(scaleX, scaleY);
			ow = std::min(width, ((int)(sw * scale + 0.5)) & ~1);
			oh = std::min(height, ((int)(sh * scale + 0.5)) & ~1);
			ox = ((width - ow) / 2) & ~1;
			oy = ((height - oh) / 2) & ~1;
			Fill(dst, pitch, width, height);
		}

		const uint8_t* base = frame->data.data();
		Plane luma = { base, sw, sh, sw, 1 };
		Plane u, v;
		if (frame->format == kFormatI420)
		{
			u = { base + (size_t)sw * sh, cw, ch, cw, 1 };
			v = { base + (size_t)sw * sh + (size_t)cw * ch, cw, ch, cw, 1 };
		}
		else
		{
			u = { base + (size_t)sw * sh, cw, ch, cw * 2, 2 };
			v = { base + (size_t)sw * sh + 1, cw, ch, cw * 2, 2 };
		}

		Rect chromaCrop = { crop.x / 2, crop.y / 2, crop.w / 2, crop.h / 2 };
		if (chromaCrop.w == (double)sw / 2) chromaCrop.w = cw;
		if (chromaCrop.h == (double)sh / 2) chromaCrop.h = ch;

		ScalePlane(luma, crop, dst + (size_t)oy * pitch + ox, pitch, 1, ow, oh, mirror);

		uint8_t* uv = dst + (size_t)pitch * height + (size_t)(oy / 2) * pitch + ox;
		ScalePlane(u, chromaCrop, uv, pitch, 2, ow / 2, oh / 2, mirror);
		ScalePlane(v, chromaCrop, uv + 1, pitch, 2, ow / 2, oh / 2, mirror);
	}
}
