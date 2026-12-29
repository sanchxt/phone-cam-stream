#include "stream.h"

using namespace std::chrono;

namespace
{
	const UINT32 kSizes[][2] = { {1920, 1080}, {1280, 720}, {3840, 2160}, {2560, 1440}, {960, 540}, {640, 360}, {1080, 1920}, {720, 1280} };
	const UINT32 kRates[] = { 30, 60 };

	HRESULT CreateType(UINT32 width, UINT32 height, UINT32 fps, IMFMediaType** out)
	{
		ComPtr<IMFMediaType> type;
		RETURN_IF_FAILED(MFCreateMediaType(&type));
		type->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
		type->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_NV12);
		type->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
		type->SetUINT32(MF_MT_ALL_SAMPLES_INDEPENDENT, TRUE);
		type->SetUINT32(MF_MT_DEFAULT_STRIDE, width);
		type->SetUINT32(MF_MT_AVG_BITRATE, width * height * 12 * fps);
		MFSetAttributeSize(type.Get(), MF_MT_FRAME_SIZE, width, height);
		MFSetAttributeRatio(type.Get(), MF_MT_FRAME_RATE, fps, 1);
		MFSetAttributeRatio(type.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
		*out = type.Detach();
		return S_OK;
	}

	bool ReadAll(HANDLE pipe, void* buffer, size_t size)
	{
		auto p = static_cast<uint8_t*>(buffer);
		while (size)
		{
			DWORD read = 0;
			if (!ReadFile(pipe, p, (DWORD)std::min<size_t>(size, 1 << 20), &read, nullptr) || !read)
				return false;
			p += read;
			size -= read;
		}
		return true;
	}
}

HRESULT MediaStream::Initialize(IMFMediaSource* source)
{
	source_ = source;

	RETURN_IF_FAILED(SetGUID(MF_DEVICESTREAM_STREAM_CATEGORY, PINNAME_VIDEO_CAPTURE));
	RETURN_IF_FAILED(SetUINT32(MF_DEVICESTREAM_STREAM_ID, 0));
	RETURN_IF_FAILED(SetUINT32(MF_DEVICESTREAM_FRAMESERVER_SHARED, 1));
	RETURN_IF_FAILED(SetUINT32(MF_DEVICESTREAM_ATTRIBUTE_FRAMESOURCE_TYPES, MFFrameSourceTypes_Color));
	RETURN_IF_FAILED(MFCreateEventQueue(&queue_));

	std::vector<ComPtr<IMFMediaType>> types;
	for (auto& size : kSizes)
	{
		for (auto fps : kRates)
		{
			ComPtr<IMFMediaType> type;
			RETURN_IF_FAILED(CreateType(size[0], size[1], fps, &type));
			types.push_back(type);
		}
	}

	std::vector<IMFMediaType*> raw;
	for (auto& type : types)
		raw.push_back(type.Get());

	RETURN_IF_FAILED(MFCreateStreamDescriptor(0, (DWORD)raw.size(), raw.data(), &descriptor_));
	ComPtr<IMFMediaTypeHandler> handler;
	RETURN_IF_FAILED(descriptor_->GetMediaTypeHandler(&handler));
	return handler->SetCurrentMediaType(raw[0]);
}

HRESULT MediaStream::SetAllocator(IUnknown* allocator)
{
	std::lock_guard lock(lock_);
	allocator_.Reset();
	return allocator->QueryInterface(IID_PPV_ARGS(&allocator_));
}

HRESULT MediaStream::Start(IMFMediaType* type)
{
	std::lock_guard lock(lock_);
	if (!queue_ || !allocator_)
		return MF_E_SHUTDOWN;

	ComPtr<IMFMediaType> current = type;
	if (!current)
	{
		ComPtr<IMFMediaTypeHandler> handler;
		RETURN_IF_FAILED(descriptor_->GetMediaTypeHandler(&handler));
		RETURN_IF_FAILED(handler->GetCurrentMediaType(&current));
	}

	UINT32 numerator = 30, denominator = 1;
	RETURN_IF_FAILED(MFGetAttributeSize(current.Get(), MF_MT_FRAME_SIZE, &width_, &height_));
	MFGetAttributeRatio(current.Get(), MF_MT_FRAME_RATE, &numerator, &denominator);
	if (!numerator || !denominator)
	{
		numerator = 30;
		denominator = 1;
	}
	frameDuration_ = 10000000LL * denominator / numerator;

	StopThreads();
	RETURN_IF_FAILED(allocator_->InitializeSampleAllocator(10, current.Get()));
	RETURN_IF_FAILED(queue_->QueueEventParamVar(MEStreamStarted, GUID_NULL, S_OK, nullptr));
	state_ = MF_STREAM_STATE_RUNNING;
	StartThreads();
	return S_OK;
}

HRESULT MediaStream::Stop()
{
	std::lock_guard lock(lock_);
	if (!queue_ || !allocator_)
		return MF_E_SHUTDOWN;

	StopThreads();
	allocator_->UninitializeSampleAllocator();
	RETURN_IF_FAILED(queue_->QueueEventParamVar(MEStreamStopped, GUID_NULL, S_OK, nullptr));
	state_ = MF_STREAM_STATE_STOPPED;
	return S_OK;
}

void MediaStream::Shutdown()
{
	std::lock_guard lock(lock_);
	StopThreads();
	if (queue_)
	{
		queue_->Shutdown();
		queue_.Reset();
	}
	descriptor_.Reset();
	source_.Reset();
	allocator_.Reset();
}

void MediaStream::StartThreads()
{
	{
		std::lock_guard lock(frameLock_);
		running_ = true;
		requests_.clear();
	}
	reader_ = std::thread([this] { ReadLoop(); });
	deliverer_ = std::thread([this] { DeliverLoop(); });
}

void MediaStream::StopThreads()
{
	{
		std::lock_guard lock(frameLock_);
		running_ = false;
		if (pipe_ != INVALID_HANDLE_VALUE)
			CancelIoEx(pipe_, nullptr);
	}
	frameSignal_.notify_all();
	stopSignal_.notify_all();
	if (reader_.joinable())
	{
		while (WaitForSingleObject(reader_.native_handle(), 20) == WAIT_TIMEOUT)
			CancelSynchronousIo(reader_.native_handle());
		reader_.join();
	}
	if (deliverer_.joinable())
		deliverer_.join();

	std::lock_guard lock(frameLock_);
	requests_.clear();
	latest_.reset();
}

void MediaStream::ReadLoop()
{
	std::shared_ptr<pcs::Frame> spare;
	for (;;)
	{
		HANDLE pipe = CreateFileW(pcs::kPipeName, GENERIC_READ, 0, nullptr, OPEN_EXISTING, 0, nullptr);
		{
			std::unique_lock lock(frameLock_);
			if (!running_)
			{
				if (pipe != INVALID_HANDLE_VALUE)
					CloseHandle(pipe);
				return;
			}
			if (pipe == INVALID_HANDLE_VALUE)
			{
				stopSignal_.wait_for(lock, milliseconds(500));
				continue;
			}
			pipe_ = pipe;
		}

		for (;;)
		{
			pcs::FrameHeader header;
			if (!ReadAll(pipe, &header, sizeof(header)))
				break;
			if (header.magic != pcs::kMagic || !header.width || !header.height ||
				header.width > pcs::kMaxDimension || header.height > pcs::kMaxDimension ||
				header.size != pcs::FrameSize(header.width, header.height))
				break;

			auto frame = spare && spare.use_count() == 1 ? std::move(spare) : std::make_shared<pcs::Frame>();
			frame->flags = header.flags;
			frame->format = header.format;
			frame->width = header.width;
			frame->height = header.height;
			frame->data.resize(header.size);
			if (!ReadAll(pipe, frame->data.data(), header.size))
				break;

			{
				std::lock_guard lock(frameLock_);
				if (!running_)
					break;
				spare = std::move(latest_);
				latest_ = std::move(frame);
				sequence_++;
			}
			frameSignal_.notify_all();
		}

		{
			std::lock_guard lock(frameLock_);
			pipe_ = INVALID_HANDLE_VALUE;
			latest_.reset();
			sequence_++;
		}
		CloseHandle(pipe);
	}
}

void MediaStream::DeliverLoop()
{
	const auto interval = nanoseconds(frameDuration_ * 100);
	const auto minGap = interval * 8 / 10;
	const auto repeatGap = interval * 2;
	auto last = steady_clock::now() - seconds(1);
	uint64_t seen = 0;

	std::unique_lock lock(frameLock_);
	while (running_)
	{
		if (requests_.empty())
		{
			frameSignal_.wait(lock);
			continue;
		}

		const auto elapsed = steady_clock::now() - last;
		const bool fresh = sequence_ != seen;
		const auto due = fresh ? minGap : repeatGap;
		if (elapsed < due)
		{
			frameSignal_.wait_for(lock, due - elapsed);
			continue;
		}

		auto token = requests_.front();
		requests_.pop_front();
		auto frame = latest_;
		seen = sequence_;
		lock.unlock();

		const HRESULT hr = Deliver(token.Get(), frame.get());
		last = steady_clock::now();

		lock.lock();
		if (FAILED(hr) && running_)
		{
			requests_.push_front(token);
			frameSignal_.wait_for(lock, milliseconds(5));
		}
	}
}

HRESULT MediaStream::Deliver(IUnknown* token, const pcs::Frame* frame)
{
	ComPtr<IMFSample> sample;
	RETURN_IF_FAILED(allocator_->AllocateSample(&sample));
	RETURN_IF_FAILED(sample->SetSampleTime(MFGetSystemTime()));
	RETURN_IF_FAILED(sample->SetSampleDuration(frameDuration_));

	ComPtr<IMFMediaBuffer> buffer;
	RETURN_IF_FAILED(sample->GetBufferByIndex(0, &buffer));

	const DWORD size = width_ * height_ * 3 / 2;
	ComPtr<IMF2DBuffer2> buffer2d;
	if (SUCCEEDED(buffer.As(&buffer2d)))
	{
		BYTE* scanline = nullptr;
		BYTE* start = nullptr;
		LONG pitch = 0;
		DWORD length = 0;
		RETURN_IF_FAILED(buffer2d->Lock2DSize(MF2DBuffer_LockFlags_Write, &scanline, &pitch, &start, &length));
		pcs::RenderNV12(frame, scanline, pitch, (int)width_, (int)height_);
		buffer2d->Unlock2D();
	}
	else
	{
		BYTE* data = nullptr;
		DWORD capacity = 0;
		RETURN_IF_FAILED(buffer->Lock(&data, &capacity, nullptr));
		if (capacity >= size)
			pcs::RenderNV12(frame, data, (int)width_, (int)width_, (int)height_);
		buffer->Unlock();
	}
	buffer->SetCurrentLength(size);

	if (token)
		RETURN_IF_FAILED(sample->SetUnknown(MFSampleExtension_Token, token));
	return queue_->QueueEventParamUnk(MEMediaSample, GUID_NULL, S_OK, sample.Get());
}

STDMETHODIMP MediaStream::QueryInterface(REFIID riid, void** ppv)
{
	if (!ppv)
		return E_POINTER;
	if (riid == IID_IUnknown || riid == IID_IMFMediaEventGenerator || riid == IID_IMFMediaStream || riid == IID_IMFMediaStream2)
		*ppv = static_cast<IMFMediaStream2*>(this);
	else if (riid == IID_IMFAttributes)
		*ppv = static_cast<IMFAttributes*>(this);
	else if (riid == __uuidof(IKsControl))
		*ppv = static_cast<IKsControl*>(this);
	else
	{
		*ppv = nullptr;
		return E_NOINTERFACE;
	}
	AddRef();
	return S_OK;
}

STDMETHODIMP MediaStream::BeginGetEvent(IMFAsyncCallback* callback, IUnknown* state)
{
	std::lock_guard lock(lock_);
	return queue_ ? queue_->BeginGetEvent(callback, state) : MF_E_SHUTDOWN;
}

STDMETHODIMP MediaStream::EndGetEvent(IMFAsyncResult* result, IMFMediaEvent** event)
{
	std::lock_guard lock(lock_);
	return queue_ ? queue_->EndGetEvent(result, event) : MF_E_SHUTDOWN;
}

STDMETHODIMP MediaStream::GetEvent(DWORD flags, IMFMediaEvent** event)
{
	ComPtr<IMFMediaEventQueue> queue;
	{
		std::lock_guard lock(lock_);
		queue = queue_;
	}
	return queue ? queue->GetEvent(flags, event) : MF_E_SHUTDOWN;
}

STDMETHODIMP MediaStream::QueueEvent(MediaEventType type, REFGUID extendedType, HRESULT status, const PROPVARIANT* value)
{
	std::lock_guard lock(lock_);
	return queue_ ? queue_->QueueEventParamVar(type, extendedType, status, value) : MF_E_SHUTDOWN;
}

STDMETHODIMP MediaStream::GetMediaSource(IMFMediaSource** source)
{
	if (!source)
		return E_POINTER;
	std::lock_guard lock(lock_);
	if (!source_)
		return MF_E_SHUTDOWN;
	return source_.CopyTo(source);
}

STDMETHODIMP MediaStream::GetStreamDescriptor(IMFStreamDescriptor** descriptor)
{
	if (!descriptor)
		return E_POINTER;
	std::lock_guard lock(lock_);
	if (!descriptor_)
		return MF_E_SHUTDOWN;
	return descriptor_.CopyTo(descriptor);
}

STDMETHODIMP MediaStream::RequestSample(IUnknown* token)
{
	{
		std::lock_guard lock(frameLock_);
		if (!running_)
			return MF_E_INVALIDREQUEST;
		requests_.emplace_back(token);
	}
	frameSignal_.notify_all();
	return S_OK;
}

STDMETHODIMP MediaStream::SetStreamState(MF_STREAM_STATE value)
{
	MF_STREAM_STATE current;
	{
		std::lock_guard lock(lock_);
		current = state_;
	}
	if (current == value)
		return S_OK;

	switch (value)
	{
	case MF_STREAM_STATE_PAUSED:
	{
		std::lock_guard lock(lock_);
		if (state_ != MF_STREAM_STATE_RUNNING)
			return MF_E_INVALID_STATE_TRANSITION;
		state_ = value;
		return S_OK;
	}
	case MF_STREAM_STATE_RUNNING:
		if (current == MF_STREAM_STATE_PAUSED)
		{
			std::lock_guard lock(lock_);
			state_ = value;
			return S_OK;
		}
		return Start(nullptr);
	case MF_STREAM_STATE_STOPPED:
		return Stop();
	default:
		return MF_E_INVALID_STATE_TRANSITION;
	}
}

STDMETHODIMP MediaStream::GetStreamState(MF_STREAM_STATE* value)
{
	if (!value)
		return E_POINTER;
	std::lock_guard lock(lock_);
	*value = state_;
	return S_OK;
}
