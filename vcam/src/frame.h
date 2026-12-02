#pragma once

#include "common.h"

namespace pcs
{
	constexpr wchar_t kPipeName[] = L"\\\\.\\pipe\\PhoneCamStream.Frames";
	constexpr uint32_t kMagic = 0x46534350; // "PCSF"
	constexpr uint32_t kMaxDimension = 8192;

	enum : uint32_t { kFormatNV12 = 0, kFormatI420 = 1 };
	enum : uint32_t { kFlagMirror = 1, kFlagFill = 2 };
	constexpr uint32_t kRotationShift = 2; // bits 2-3: clockwise quarter turns

#pragma pack(push, 1)
	struct FrameHeader
	{
		uint32_t magic;
		uint32_t flags;
		uint32_t format;
		uint32_t width;
		uint32_t height;
		uint32_t size;
	};
#pragma pack(pop)

	struct Frame
	{
		uint32_t flags = 0;
		uint32_t format = 0;
		uint32_t width = 0;
		uint32_t height = 0;
		std::vector<uint8_t> data;
	};

	inline uint32_t FrameSize(uint32_t w, uint32_t h)
	{
		return w * h + 2 * ((w + 1) / 2) * ((h + 1) / 2);
	}

	// Scales any frame into an NV12 destination, letterboxing (or cropping when kFlagFill is set).
	void RenderNV12(const Frame* frame, uint8_t* dst, int pitch, int width, int height);
}
