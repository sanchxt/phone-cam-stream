#pragma once

#include "attributes.h"
#include "frame.h"

struct MediaStream final : AttributesImpl<IMFAttributes>, IMFMediaStream2, IKsControl
{
	MediaStream() { ++g_objectCount; }
	~MediaStream() { StopThreads(); --g_objectCount; }

	HRESULT Initialize(IMFMediaSource* source);
	HRESULT SetAllocator(IUnknown* allocator);
	HRESULT Start(IMFMediaType* type);
	HRESULT Stop();
	void Shutdown();

	// IUnknown
	STDMETHODIMP QueryInterface(REFIID riid, void** ppv) override;
	PCS_REFCOUNT()

	// IMFMediaEventGenerator
	STDMETHODIMP BeginGetEvent(IMFAsyncCallback* callback, IUnknown* state) override;
	STDMETHODIMP EndGetEvent(IMFAsyncResult* result, IMFMediaEvent** event) override;
	STDMETHODIMP GetEvent(DWORD flags, IMFMediaEvent** event) override;
	STDMETHODIMP QueueEvent(MediaEventType type, REFGUID extendedType, HRESULT status, const PROPVARIANT* value) override;

	// IMFMediaStream
	STDMETHODIMP GetMediaSource(IMFMediaSource** source) override;
	STDMETHODIMP GetStreamDescriptor(IMFStreamDescriptor** descriptor) override;
	STDMETHODIMP RequestSample(IUnknown* token) override;

	// IMFMediaStream2
	STDMETHODIMP SetStreamState(MF_STREAM_STATE value) override;
	STDMETHODIMP GetStreamState(MF_STREAM_STATE* value) override;

	// IKsControl
	STDMETHODIMP KsProperty(PKSPROPERTY, ULONG, LPVOID, ULONG, ULONG*) override { return HRESULT_FROM_WIN32(ERROR_SET_NOT_FOUND); }
	STDMETHODIMP KsMethod(PKSMETHOD, ULONG, LPVOID, ULONG, ULONG*) override { return HRESULT_FROM_WIN32(ERROR_SET_NOT_FOUND); }
	STDMETHODIMP KsEvent(PKSEVENT, ULONG, LPVOID, ULONG, ULONG*) override { return HRESULT_FROM_WIN32(ERROR_SET_NOT_FOUND); }

private:
	void StartThreads();
	void StopThreads();
	void ReadLoop();
	void DeliverLoop();
	HRESULT Deliver(IUnknown* token, const pcs::Frame* frame);

	std::mutex lock_;
	MF_STREAM_STATE state_ = MF_STREAM_STATE_STOPPED;
	ComPtr<IMFStreamDescriptor> descriptor_;
	ComPtr<IMFMediaEventQueue> queue_;
	ComPtr<IMFMediaSource> source_;
	ComPtr<IMFVideoSampleAllocatorEx> allocator_;
	UINT32 width_ = 1920;
	UINT32 height_ = 1080;
	LONGLONG frameDuration_ = 333333;

	std::mutex frameLock_;
	std::condition_variable frameSignal_;
	std::condition_variable stopSignal_;
	std::shared_ptr<pcs::Frame> latest_;
	uint64_t sequence_ = 0;
	std::deque<ComPtr<IUnknown>> requests_;
	HANDLE pipe_ = INVALID_HANDLE_VALUE;
	bool running_ = false;
	std::thread reader_;
	std::thread deliverer_;
};
