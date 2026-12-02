#pragma once

#include "common.h"

// Forwards IMFAttributes to an inner store so a COM object can expose it alongside other interfaces.
template <class I>
struct AttributesImpl : I
{
	ComPtr<IMFAttributes> attrs_;

	AttributesImpl() { MFCreateAttributes(&attrs_, 0); }

	STDMETHODIMP GetItem(REFGUID k, PROPVARIANT* v) override { return attrs_->GetItem(k, v); }
	STDMETHODIMP GetItemType(REFGUID k, MF_ATTRIBUTE_TYPE* t) override { return attrs_->GetItemType(k, t); }
	STDMETHODIMP CompareItem(REFGUID k, REFPROPVARIANT v, BOOL* r) override { return attrs_->CompareItem(k, v, r); }
	STDMETHODIMP Compare(IMFAttributes* o, MF_ATTRIBUTES_MATCH_TYPE t, BOOL* r) override { return attrs_->Compare(o, t, r); }
	STDMETHODIMP GetUINT32(REFGUID k, UINT32* v) override { return attrs_->GetUINT32(k, v); }
	STDMETHODIMP GetUINT64(REFGUID k, UINT64* v) override { return attrs_->GetUINT64(k, v); }
	STDMETHODIMP GetDouble(REFGUID k, double* v) override { return attrs_->GetDouble(k, v); }
	STDMETHODIMP GetGUID(REFGUID k, GUID* v) override { return attrs_->GetGUID(k, v); }
	STDMETHODIMP GetStringLength(REFGUID k, UINT32* l) override { return attrs_->GetStringLength(k, l); }
	STDMETHODIMP GetString(REFGUID k, LPWSTR v, UINT32 s, UINT32* l) override { return attrs_->GetString(k, v, s, l); }
	STDMETHODIMP GetAllocatedString(REFGUID k, LPWSTR* v, UINT32* l) override { return attrs_->GetAllocatedString(k, v, l); }
	STDMETHODIMP GetBlobSize(REFGUID k, UINT32* s) override { return attrs_->GetBlobSize(k, s); }
	STDMETHODIMP GetBlob(REFGUID k, UINT8* b, UINT32 s, UINT32* l) override { return attrs_->GetBlob(k, b, s, l); }
	STDMETHODIMP GetAllocatedBlob(REFGUID k, UINT8** b, UINT32* s) override { return attrs_->GetAllocatedBlob(k, b, s); }
	STDMETHODIMP GetUnknown(REFGUID k, REFIID riid, LPVOID* v) override { return attrs_->GetUnknown(k, riid, v); }
	STDMETHODIMP SetItem(REFGUID k, REFPROPVARIANT v) override { return attrs_->SetItem(k, v); }
	STDMETHODIMP DeleteItem(REFGUID k) override { return attrs_->DeleteItem(k); }
	STDMETHODIMP DeleteAllItems() override { return attrs_->DeleteAllItems(); }
	STDMETHODIMP SetUINT32(REFGUID k, UINT32 v) override { return attrs_->SetUINT32(k, v); }
	STDMETHODIMP SetUINT64(REFGUID k, UINT64 v) override { return attrs_->SetUINT64(k, v); }
	STDMETHODIMP SetDouble(REFGUID k, double v) override { return attrs_->SetDouble(k, v); }
	STDMETHODIMP SetGUID(REFGUID k, REFGUID v) override { return attrs_->SetGUID(k, v); }
	STDMETHODIMP SetString(REFGUID k, LPCWSTR v) override { return attrs_->SetString(k, v); }
	STDMETHODIMP SetBlob(REFGUID k, const UINT8* b, UINT32 s) override { return attrs_->SetBlob(k, b, s); }
	STDMETHODIMP SetUnknown(REFGUID k, IUnknown* v) override { return attrs_->SetUnknown(k, v); }
	STDMETHODIMP LockStore() override { return attrs_->LockStore(); }
	STDMETHODIMP UnlockStore() override { return attrs_->UnlockStore(); }
	STDMETHODIMP GetCount(UINT32* c) override { return attrs_->GetCount(c); }
	STDMETHODIMP GetItemByIndex(UINT32 i, GUID* k, PROPVARIANT* v) override { return attrs_->GetItemByIndex(i, k, v); }
	STDMETHODIMP CopyAllItems(IMFAttributes* d) override { return attrs_->CopyAllItems(d); }
};

extern std::atomic<long> g_objectCount;

#define PCS_REFCOUNT() \
	std::atomic<ULONG> refs_{1}; \
	STDMETHODIMP_(ULONG) AddRef() override { return ++refs_; } \
	STDMETHODIMP_(ULONG) Release() override { ULONG r = --refs_; if (!r) delete this; return r; }
