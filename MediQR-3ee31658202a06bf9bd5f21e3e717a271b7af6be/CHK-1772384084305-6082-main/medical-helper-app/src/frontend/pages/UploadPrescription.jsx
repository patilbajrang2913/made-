import React, { useState, useRef, useEffect } from 'react';
import {
  FileText, Zap, UploadCloud, CheckCircle, Loader, AlertTriangle,
  Volume2, Trash2, Clock, ImageIcon, RefreshCw, X
} from 'lucide-react';
import toast from 'react-hot-toast';
import Tesseract from 'tesseract.js';
import { ref, uploadBytesResumable, getDownloadURL, deleteObject } from 'firebase/storage';
import { storage } from '../../firebase/firebase-config';
import {
  getAllMedicines,
  savePrescription,
  getUserPrescriptions,
  deletePrescription,
} from '../../firebase/firestoreService';
import { searchOpenFdaByName } from '../services/openFdaService';
import { useAuth } from '../context/AuthContext';
import { useLanguage } from '../context/LanguageContext';

// ─── HELPERS ──────────────────────────────────────────────────────────────────
function getField(med, field, language) {
  return med[`${field}_${language}`] || med[`${field}_en`] || med[field] || '';
}

const headingTranslations = {
  en: { explanation: 'Simple Explanation', usage: 'Usage Instructions', precautions: 'Precautions', sideEffects: 'Side Effects', listen: 'Listen' },
  hi: { explanation: 'सरल व्याख्या', usage: 'उपयोग के निर्देश', precautions: 'सावधानियां', sideEffects: 'दुष्प्रभाव', listen: 'सुनें' },
  mr: { explanation: 'सोपे स्पष्टीकरण', usage: 'वापराच्या सूचना', precautions: 'सावधगिरी', sideEffects: 'दुष्परिणाम', listen: 'ऐका' },
};

// ─── MAIN COMPONENT ───────────────────────────────────────────────────────────
export default function UploadPrescription() {
  const { currentUser } = useAuth();
  const { language, setLanguage, LANGUAGES } = useLanguage();
  const t = headingTranslations[language] || headingTranslations.en;

  // Upload / OCR state
  const [isProcessing, setIsProcessing] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [processingStep, setProcessingStep] = useState(''); // granular status label
  const [ocrText, setOcrText] = useState('');
  const [medicines, setMedicines] = useState([]);
  const [previewUrl, setPreviewUrl] = useState(null);
  const [hasScanned, setHasScanned] = useState(false);
  const fileInputRef = useRef(null);
  const timeoutRef = useRef(null);    // for the 60s safety timeout

  // Safety timeout: if processing hangs > 60 s, release the UI
  const TIMEOUT_MS = 60_000;

  // Previous prescriptions state
  const [prescriptions, setPrescriptions] = useState([]);
  const [loadingHistory, setLoadingHistory] = useState(true);
  const [deletingId, setDeletingId] = useState(null);
  const [selectedPrescription, setSelectedPrescription] = useState(null); // for lightbox

  // ── Fetch existing prescriptions on mount ─────────────────────────────────
  useEffect(() => {
    fetchPrescriptions();
  }, [currentUser]);

  async function fetchPrescriptions() {
    if (!currentUser) return;
    setLoadingHistory(true);
    try {
      console.log('[Prescriptions] Fetching for uid:', currentUser.uid);
      const data = await getUserPrescriptions(currentUser.uid);
      console.log('[Prescriptions] Fetched', data.length, 'records:', data);
      setPrescriptions(data);
    } catch (err) {
      console.error('[Prescriptions] Fetch error:', err.code, err.message);
      if (err.code === 'permission-denied') {
        toast.error(
          '🔒 Firestore permission denied. Please update your Firestore Security Rules (see FIREBASE_RULES_FIX.md).',
          { duration: 8000 }
        );
      } else {
        toast.error('Could not load prescription history. Check console for details.');
      }
    } finally {
      setLoadingHistory(false);
    }
  }

  // ── Upload handler ────────────────────────────────────────────────────────
  const handleFileUpload = async (event) => {
    const file = event.target.files[0];
    // Reset input so same file can be re-selected
    event.target.value = '';
    if (!file) return;

    if (!currentUser) {
      toast.error('You must be logged in to upload prescriptions.');
      return;
    }

    // Show local preview immediately
    const objectUrl = URL.createObjectURL(file);
    setPreviewUrl(objectUrl);

    try {
      setIsProcessing(true);
      setUploadProgress(0);
      setProcessingStep('Preparing upload…');
      setMedicines([]);
      setHasScanned(false);
      setOcrText('');

      // Safety timeout — releases UI if anything hangs > 60 s
      timeoutRef.current = setTimeout(() => {
        console.warn('[Prescriptions] Processing timeout hit after 60s — releasing UI.');
        setIsProcessing(false);
        setProcessingStep('');
        toast.error('Processing timed out. Please try again with a smaller image.', { duration: 6000 });
      }, TIMEOUT_MS);

      // ── STEP 1: Upload to Firebase Storage ──────────────────────────────
      console.log('[Prescriptions] STEP 1 — Uploading to Firebase Storage...');
      setProcessingStep('☁️ Uploading image…');
      toast('Uploading image…', { icon: '☁️', duration: 3000 });

      const timestamp = Date.now();
      const safeFileName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
      const storagePath = `prescriptions/${currentUser.uid}/${timestamp}_${safeFileName}`;
      console.log('[Prescriptions] Storage path:', storagePath);
      const storageRef = ref(storage, storagePath);

      const uploadTask = uploadBytesResumable(storageRef, file);

      const imageUrl = await new Promise((resolve, reject) => {
        uploadTask.on(
          'state_changed',
          (snapshot) => {
            const pct = Math.round((snapshot.bytesTransferred / snapshot.totalBytes) * 100);
            setUploadProgress(pct);
            setProcessingStep(`☁️ Uploading… ${pct}%`);
          },
          (error) => {
            console.error('[Prescriptions] Storage upload error:', error.code, error.message);
            reject(error);
          },
          async () => {
            console.log('[Prescriptions] Upload complete. Getting download URL…');
            const url = await getDownloadURL(uploadTask.snapshot.ref);
            console.log('[Prescriptions] Download URL:', url);
            resolve(url);
          }
        );
      });

      toast.success('Image uploaded to cloud!', { icon: '✅' });

      // ── STEP 2: Run OCR (Tesseract) ──────────────────────────────────────
      console.log('[Prescriptions] STEP 2 — Running OCR with Tesseract…');
      setProcessingStep('🔍 Extracting text with AI…');
      toast('Analyzing prescription with AI…', { icon: '🔍', duration: 4000 });

      const { data: { text } } = await Tesseract.recognize(file, 'eng', {
        logger: (m) => {
          if (m.status === 'recognizing text') {
            const pct = Math.round((m.progress || 0) * 100);
            setProcessingStep(`🔍 Reading text… ${pct}%`);
          }
        },
      });
      const lowerText = text.toLowerCase();
      setOcrText(text);
      console.log('[Prescriptions] OCR complete. Extracted text length:', text.length);
      console.log('[Prescriptions] OCR raw text (first 300 chars):', text.slice(0, 300));

      // ── STEP 3: Match medicines ───────────────────────────────────────────
      console.log('[Prescriptions] STEP 3 — Matching medicines in local DB…');
      setProcessingStep('💊 Matching medicines…');
      const allMeds = await getAllMedicines();
      console.log('[Prescriptions] Total medicines in DB:', allMeds.length);

      let foundMeds = allMeds.filter(
        (med) => med.name && lowerText.includes(med.name.toLowerCase())
      );
      console.log('[Prescriptions] Local matches found:', foundMeds.map(m => m.name));

      // OpenFDA fallback
      if (foundMeds.length === 0) {
        const candidates = lowerText.match(/[a-z]{5,}/g) || [];
        if (candidates.length > 0) {
          setProcessingStep('🌐 Searching FDA database…');
          toast('Searching external FDA database…', { icon: '☁️' });
          const longestWord = candidates.reduce((a, b) => (a.length > b.length ? a : b), '');
          console.log('[Prescriptions] FDA fallback — searching for:', longestWord);
          const externalMeds = await searchOpenFdaByName(longestWord || candidates[0]);
          if (externalMeds && externalMeds.length > 0) {
            foundMeds = externalMeds.slice(0, 3);
            console.log('[Prescriptions] FDA matches:', foundMeds.map(m => m.name));
            toast.success('Found matches from external FDA!', { icon: '🌐' });
          }
        }
      }

      setMedicines(foundMeds);
      setHasScanned(true);

      // ── STEP 4: Save metadata to Firestore ───────────────────────────────
      console.log('[Prescriptions] STEP 4 — Saving to Firestore…');
      setProcessingStep('💾 Saving to database…');
      const medicineNames = foundMeds.map((m) => m.name || 'Unknown').filter(Boolean);
      const docRef = await savePrescription(currentUser.uid, {
        imageUrl,
        storagePath,
        fileName: file.name,
        ocrText: text,
        medicines: medicineNames,
      });
      console.log('[Prescriptions] Firestore document saved! ID:', docRef?.id);

      toast.success(
        foundMeds.length > 0
          ? `✅ Saved! Found ${foundMeds.length} medicine(s).`
          : '✅ Prescription saved (no medicines matched).'
      );

      // ── STEP 5: Refresh history list ─────────────────────────────────────
      setProcessingStep('🔄 Refreshing history…');
      await fetchPrescriptions();

    } catch (err) {
      console.error('[Prescriptions] Upload/processing error — code:', err.code, '| message:', err.message, err);

      if (err.code === 'storage/unauthorized') {
        toast.error(
          '🔒 Storage permission denied!\nGo to Firebase Console → Storage → Rules and allow authenticated uploads.\n(See FIREBASE_RULES_FIX.md)',
          { duration: 10000 }
        );
      } else if (err.code === 'storage/unknown') {
        toast.error(
          '❌ Storage bucket error. Verify VITE_FIREBASE_STORAGE_BUCKET in your .env file.',
          { duration: 8000 }
        );
      } else if (err.code === 'permission-denied') {
        toast.error(
          '🔒 Firestore permission denied!\nGo to Firebase Console → Firestore → Rules and allow access to the prescriptions collection.\n(See FIREBASE_RULES_FIX.md)',
          { duration: 10000 }
        );
      } else {
        toast.error(`Failed to process prescription: ${err.message || 'Unknown error'}. Check console.`);
      }
    } finally {
      clearTimeout(timeoutRef.current);
      setIsProcessing(false);
      setUploadProgress(0);
      setProcessingStep('');
    }
  };

  // ── Delete handler ────────────────────────────────────────────────────────
  const handleDelete = async (prescription) => {
    if (!window.confirm('Delete this prescription?')) return;
    setDeletingId(prescription.id);
    try {
      // Delete from Storage
      if (prescription.storagePath) {
        try {
          const storageRef = ref(storage, prescription.storagePath);
          await deleteObject(storageRef);
        } catch (storageErr) {
          // File might already be gone — continue with Firestore delete
          console.warn('Storage delete warning:', storageErr.message);
        }
      }
      // Delete from Firestore
      await deletePrescription(prescription.id);
      setPrescriptions((prev) => prev.filter((p) => p.id !== prescription.id));
      toast.success('Prescription deleted.');
    } catch (err) {
      console.error('Delete error:', err);
      toast.error('Failed to delete prescription.');
    } finally {
      setDeletingId(null);
    }
  };

  // ── Audio ─────────────────────────────────────────────────────────────────
  const playAudio = (medicine) => {
    window.speechSynthesis.cancel();
    const explanation = getField(medicine, 'simpleExplanation', language);
    const usage = getField(medicine, 'usageInstructions', language);
    const precautions = getField(medicine, 'precautions', language);
    const sideEffects = getField(medicine, 'sideEffects', language);

    let textToSpeak = `${medicine.name}. `;
    if (explanation) textToSpeak += `${explanation}. `;
    if (usage) textToSpeak += `${usage}. `;
    if (precautions) textToSpeak += `${precautions}. `;
    if (sideEffects) textToSpeak += `${sideEffects}. `;

    const utterance = new SpeechSynthesisUtterance(textToSpeak);
    utterance.lang = language === 'hi' ? 'hi-IN' : language === 'mr' ? 'mr-IN' : 'en-US';
    const voices = window.speechSynthesis.getVoices();
    let bestVoice = voices.find((v) => v.lang === utterance.lang);
    if (!bestVoice && language === 'mr') bestVoice = voices.find((v) => v.lang === 'hi-IN');
    if (bestVoice) utterance.voice = bestVoice;
    window.speechSynthesis.speak(utterance);
  };

  // ─────────────────────────────────────────────────────────────────────────
  return (
    <div className="space-y-8 animate-fade-in pb-10 max-w-4xl mx-auto">

      {/* ── Header ── */}
      <div className="flex items-center gap-4">
        <div className="p-3 bg-gradient-to-br from-indigo-500 to-indigo-700 rounded-2xl shadow-lg shadow-indigo-500/20">
          <FileText className="w-6 h-6 text-white" />
        </div>
        <div>
          <h1 className="text-3xl font-extrabold text-[var(--text-primary)] tracking-tight">Upload Prescription</h1>
          <p className="text-[var(--text-secondary)] text-sm mt-1 font-medium flex items-center gap-2">
            <Zap className="w-4 h-4 text-indigo-500" /> AI-powered text extraction + cloud storage
          </p>
        </div>
      </div>

      {/* Hidden file input */}
      <input
        type="file"
        accept="image/*"
        ref={fileInputRef}
        onChange={handleFileUpload}
        className="hidden"
      />

      {/* ── Upload Area ── */}
      <div
        className="premium-glass rounded-3xl overflow-hidden relative group border-2 border-dashed border-[var(--border-color)] hover:border-indigo-500/50 transition-colors cursor-pointer"
        onClick={() => !isProcessing && fileInputRef.current?.click()}
      >
        <div className="w-full bg-[var(--bg-secondary)] flex flex-col items-center justify-center relative overflow-hidden min-h-[280px]">
          {/* Show preview behind at all times — even during processing */}
          {previewUrl && (
            <img
              src={previewUrl}
              alt="Prescription preview"
              className={`w-full h-full object-contain absolute inset-0 z-0 transition-opacity duration-500 ${
                isProcessing ? 'opacity-20' : 'opacity-35'
              }`}
            />
          )}

          <div className="flex flex-col items-center justify-center h-full w-full py-14 relative z-10 gap-4">
            <div className="w-48 h-36 border-4 border-indigo-500/60 rounded-3xl relative bg-[var(--bg-primary)] shadow-lg flex flex-col items-center justify-center overflow-hidden gap-2">
              {isProcessing ? (
                <>
                  <Loader className="w-10 h-10 text-indigo-500 animate-spin" />
                  {uploadProgress > 0 && uploadProgress < 100 ? (
                    <div className="w-3/4">
                      <div className="w-full bg-indigo-200/20 rounded-full h-1.5">
                        <div
                          className="bg-indigo-500 h-1.5 rounded-full transition-all duration-300"
                          style={{ width: `${uploadProgress}%` }}
                        />
                      </div>
                      <span className="text-xs text-indigo-400 font-bold mt-1 text-center block">{uploadProgress}%</span>
                    </div>
                  ) : (
                    <span className="text-xs font-bold text-indigo-500 text-center px-2 animate-pulse leading-tight">
                      {processingStep || 'Scanning…'}
                    </span>
                  )}
                </>
              ) : (
                <UploadCloud className="w-10 h-10 text-indigo-500/60 group-hover:scale-110 transition-transform" />
              )}
            </div>
            <p className="text-[var(--text-primary)] font-bold text-lg mt-2">
              {isProcessing ? processingStep || 'Processing… please wait' : 'Click to Upload Prescription'}
            </p>
            {!isProcessing && (
              <p className="text-[var(--text-secondary)] text-sm font-medium px-4 text-center max-w-sm">
                Upload a clear image of your prescription. We'll extract medicines and save everything to your account.
              </p>
            )}
            {isProcessing && (
              <p className="text-xs text-indigo-400 font-medium animate-pulse">
                This may take up to 60 seconds…
              </p>
            )}
          </div>
        </div>
      </div>

      {/* ── Language Selector ── */}
      {hasScanned && medicines.length > 0 && (
        <div className="flex items-center justify-end">
          <div className="flex items-center gap-1 p-1 bg-[var(--bg-secondary)] rounded-xl border border-[var(--border-color)]">
            {LANGUAGES.map((l) => (
              <button
                key={l.code}
                onClick={() => setLanguage(l.code)}
                className={`px-4 py-1.5 rounded-lg text-sm font-bold transition-all ${
                  language === l.code
                    ? 'bg-indigo-600 text-white shadow'
                    : 'text-[var(--text-secondary)] hover:text-indigo-500'
                }`}
              >
                {l.full}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* ── OCR Results ── */}
      {hasScanned && (
        <div className="space-y-6 animate-fade-in mt-4">
          {medicines.length === 0 ? (
            <div className="premium-glass p-6 rounded-2xl border border-amber-500/30 bg-amber-500/5 flex items-start gap-4">
              <AlertTriangle className="w-8 h-8 text-amber-500 flex-shrink-0 mt-0.5" />
              <div>
                <p className="font-bold text-[var(--text-primary)] text-lg mb-1">No medicines recognized</p>
                <p className="text-[var(--text-secondary)] text-sm font-medium">
                  We couldn't identify any medicines from this prescription. Ensure the image is clear and well-lit.
                </p>
                <div className="mt-4 p-4 bg-black/5 dark:bg-white/5 rounded-xl border border-[var(--border-color)]">
                  <p className="text-xs text-[var(--text-secondary)] font-mono font-bold mb-2">RAW EXTRACTED TEXT:</p>
                  <p className="text-sm font-mono text-[var(--text-primary)] whitespace-pre-wrap">{ocrText || '(No text extracted)'}</p>
                </div>
              </div>
            </div>
          ) : (
            <>
              <h2 className="text-2xl font-bold flex items-center gap-2 text-[var(--text-primary)]">
                <CheckCircle className="text-emerald-500 w-6 h-6" /> Recognized Medicines ({medicines.length})
              </h2>
              <div className="grid grid-cols-1 gap-6">
                {medicines.map((medicine) => (
                  <div key={medicine.id} className="premium-glass rounded-3xl overflow-hidden hover:shadow-xl transition-shadow relative">
                    <div className="absolute left-0 top-0 bottom-0 w-1.5 bg-indigo-500" />
                    <div className="p-6 md:p-8 space-y-6">
                      <div className="flex flex-col md:flex-row md:items-start justify-between gap-4">
                        <div>
                          <h2 className="text-3xl font-extrabold text-[var(--text-primary)] tracking-tight">{medicine.name}</h2>
                          <div className="flex flex-wrap items-center gap-2 mt-2">
                            {medicine.dosage && (
                              <span className="inline-block px-4 py-1 bg-indigo-500/10 text-indigo-500 font-bold text-sm rounded-full">
                                {medicine.dosage}
                              </span>
                            )}
                            {medicine.isLocal === false && (
                              <span className="inline-block px-4 py-1 bg-blue-500/10 text-blue-500 font-bold text-sm rounded-full border border-blue-500/20">
                                🌐 FDA External Data
                              </span>
                            )}
                          </div>
                        </div>
                        <button
                          onClick={() => playAudio(medicine)}
                          title={t.listen}
                          className="flex items-center gap-2 px-4 py-2 bg-[var(--bg-secondary)] hover:bg-indigo-500/10 hover:text-indigo-500 text-[var(--text-primary)] rounded-xl font-bold transition flex-shrink-0 border border-[var(--border-color)] shadow-sm"
                        >
                          <Volume2 className="w-5 h-5 flex-shrink-0" />
                          <span className="hidden sm:inline">{t.listen}</span>
                        </button>
                      </div>

                      {getField(medicine, 'simpleExplanation', language) && (
                        <div className="p-4 bg-indigo-500/5 border border-indigo-500/20 rounded-2xl">
                          <p className="text-sm font-bold text-indigo-500 mb-1 uppercase tracking-wider flex items-center gap-1">
                            💡 {t.explanation}
                          </p>
                          <p className="text-[var(--text-primary)] text-lg font-medium leading-relaxed">
                            {getField(medicine, 'simpleExplanation', language)}
                          </p>
                        </div>
                      )}

                      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                        {getField(medicine, 'usageInstructions', language) && (
                          <DetailSection icon="📋" title={t.usage} text={getField(medicine, 'usageInstructions', language)} color="blue" />
                        )}
                        {getField(medicine, 'precautions', language) && (
                          <DetailSection icon="⚠️" title={t.precautions} text={getField(medicine, 'precautions', language)} color="amber" />
                        )}
                        {getField(medicine, 'sideEffects', language) && (
                          <DetailSection icon="🩺" title={t.sideEffects} text={getField(medicine, 'sideEffects', language)} color="red" />
                        )}
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              {/* Raw OCR debug */}
              <div className="mt-4 p-4 bg-black/5 dark:bg-white/5 rounded-xl border border-[var(--border-color)]">
                <p className="text-xs text-[var(--text-secondary)] font-mono font-bold mb-2">RAW EXTRACTED TEXT (debug):</p>
                <p className="text-sm font-mono text-[var(--text-primary)] whitespace-pre-wrap max-h-40 overflow-y-auto">{ocrText}</p>
              </div>
            </>
          )}
        </div>
      )}

      {/* ── Previous Prescriptions ── */}
      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-xl font-bold text-[var(--text-primary)] flex items-center gap-2">
            <Clock className="w-5 h-5 text-indigo-400" /> Saved Prescriptions
          </h2>
          <button
            onClick={fetchPrescriptions}
            disabled={loadingHistory}
            className="flex items-center gap-2 px-3 py-1.5 rounded-xl text-sm font-bold bg-[var(--bg-secondary)] border border-[var(--border-color)] text-[var(--text-secondary)] hover:text-indigo-500 hover:border-indigo-500/40 transition disabled:opacity-50"
          >
            <RefreshCw className={`w-4 h-4 ${loadingHistory ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>

        {loadingHistory ? (
          <div className="flex items-center justify-center py-12">
            <Loader className="w-8 h-8 text-indigo-500 animate-spin" />
          </div>
        ) : prescriptions.length === 0 ? (
          <div className="premium-glass rounded-3xl p-10 text-center border-2 border-dashed border-[var(--glass-border)] flex flex-col items-center gap-3">
            <div className="p-4 bg-[var(--bg-secondary)] rounded-full ring-1 ring-[var(--border-color)]">
              <ImageIcon className="w-8 h-8 text-[var(--text-secondary)] opacity-40" />
            </div>
            <p className="font-bold text-[var(--text-primary)]">No prescriptions saved yet</p>
            <p className="text-[var(--text-secondary)] text-sm max-w-xs">
              Upload your first prescription above to see it stored here.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
            {prescriptions.map((pres) => (
              <PrescriptionCard
                key={pres.id}
                prescription={pres}
                onDelete={handleDelete}
                onView={setSelectedPrescription}
                deletingId={deletingId}
              />
            ))}
          </div>
        )}
      </div>

      {/* ── Image Lightbox ── */}
      {selectedPrescription && (
        <div
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setSelectedPrescription(null)}
        >
          <div
            className="relative max-w-2xl w-full bg-[var(--bg-primary)] rounded-3xl overflow-hidden shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              onClick={() => setSelectedPrescription(null)}
              className="absolute top-3 right-3 z-10 p-2 bg-black/40 hover:bg-black/60 rounded-full text-white transition"
            >
              <X className="w-5 h-5" />
            </button>
            <img
              src={selectedPrescription.imageUrl}
              alt={selectedPrescription.fileName || 'Prescription'}
              className="w-full max-h-[80vh] object-contain"
            />
            <div className="p-4 border-t border-[var(--border-color)]">
              <p className="text-sm font-bold text-[var(--text-primary)] truncate">{selectedPrescription.fileName}</p>
              {selectedPrescription.medicines?.length > 0 && (
                <p className="text-xs text-[var(--text-secondary)] mt-1">
                  Medicines: {selectedPrescription.medicines.join(', ')}
                </p>
              )}
              {selectedPrescription.uploadedAt?.seconds && (
                <p className="text-xs text-[var(--text-secondary)] mt-1 flex items-center gap-1">
                  <Clock className="w-3 h-3" />
                  {new Date(selectedPrescription.uploadedAt.seconds * 1000).toLocaleString()}
                </p>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ─── SUB-COMPONENTS ───────────────────────────────────────────────────────────

function PrescriptionCard({ prescription, onDelete, onView, deletingId }) {
  const isDeleting = deletingId === prescription.id;
  return (
    <div className="premium-glass rounded-2xl overflow-hidden flex flex-col hover:shadow-lg hover:border-indigo-500/30 transition-all duration-300 group">
      {/* Thumbnail */}
      <div
        className="h-44 bg-[var(--bg-secondary)] flex items-center justify-center overflow-hidden cursor-pointer relative"
        onClick={() => onView(prescription)}
      >
        {prescription.imageUrl ? (
          <img
            src={prescription.imageUrl}
            alt={prescription.fileName || 'Prescription'}
            className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-500"
            onError={(e) => { e.target.style.display = 'none'; }}
          />
        ) : (
          <ImageIcon className="w-10 h-10 text-[var(--text-secondary)] opacity-30" />
        )}
        <div className="absolute inset-0 bg-indigo-500/0 group-hover:bg-indigo-500/10 transition-colors duration-300 flex items-center justify-center opacity-0 group-hover:opacity-100">
          <span className="text-white text-xs font-bold bg-black/50 px-3 py-1 rounded-full backdrop-blur-sm">View</span>
        </div>
      </div>

      {/* Info */}
      <div className="p-4 flex-1 flex flex-col gap-2">
        <p className="text-sm font-bold text-[var(--text-primary)] truncate" title={prescription.fileName}>
          {prescription.fileName || 'Prescription'}
        </p>
        {prescription.medicines?.length > 0 ? (
          <div className="flex flex-wrap gap-1">
            {prescription.medicines.slice(0, 3).map((m, i) => (
              <span key={i} className="text-xs px-2 py-0.5 bg-indigo-500/10 text-indigo-500 rounded-full font-semibold">
                {m}
              </span>
            ))}
            {prescription.medicines.length > 3 && (
              <span className="text-xs px-2 py-0.5 bg-[var(--bg-secondary)] text-[var(--text-secondary)] rounded-full font-semibold">
                +{prescription.medicines.length - 3} more
              </span>
            )}
          </div>
        ) : (
          <p className="text-xs text-[var(--text-secondary)]">No medicines matched</p>
        )}
        {prescription.uploadedAt?.seconds && (
          <p className="text-xs text-[var(--text-secondary)] flex items-center gap-1 mt-auto">
            <Clock className="w-3 h-3" />
            {new Date(prescription.uploadedAt.seconds * 1000).toLocaleDateString('en-US', {
              dateStyle: 'medium',
            })}
          </p>
        )}
      </div>

      {/* Delete */}
      <div className="px-4 pb-4">
        <button
          onClick={() => onDelete(prescription)}
          disabled={isDeleting}
          className="w-full flex items-center justify-center gap-2 py-2 rounded-xl text-sm font-bold text-red-500 hover:bg-red-500/10 border border-red-500/20 transition disabled:opacity-50"
        >
          {isDeleting ? <Loader className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />}
          {isDeleting ? 'Deleting…' : 'Delete'}
        </button>
      </div>
    </div>
  );
}

function DetailSection({ icon, title, text, color }) {
  const colors = {
    blue: 'bg-blue-500/5 border-blue-500/20',
    amber: 'bg-amber-500/5 border-amber-500/20',
    red: 'bg-red-500/5 border-red-500/20',
  };
  return (
    <div className={`rounded-2xl border p-4 ${colors[color] || ''}`}>
      <p className="font-bold text-[var(--text-primary)] mb-2 flex items-center gap-2 text-sm uppercase tracking-wider">
        {icon} {title}
      </p>
      <p className="text-[var(--text-secondary)] text-sm font-medium leading-relaxed">{text}</p>
    </div>
  );
}
