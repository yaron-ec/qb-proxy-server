import { useState, useEffect, useCallback } from "react";
import { useAuth } from "@/lib/AuthContext";
import { routing as routingApi } from "@/api/railway";
import { Link } from "react-router-dom";
import { MapPin, Clock, User, Phone, ExternalLink, Navigation, Filter, RefreshCw, AlertTriangle, List, Map as MapIcon, ChevronDown, X } from "lucide-react";
import { formatPhone, toTitleCase } from "@/lib/formatters";
import MapView from "@/components/dailymap/MapView";
import AppointmentList from "@/components/dailymap/AppointmentList";
import MapFilters from "@/components/dailymap/MapFilters";
import { getOwnerColor } from "@/lib/ownerColors";
import { getAppleMapsDirectionsUrl, getAppleMapsDirectionsUrlFromCoords } from "@/lib/myDayDirections";

// PRODUCTIZATION: EC's own known email-alias list (a sales_rep user whose
// login email differs from their stored full_name) — see
// crm-frontend/src/lib/ownerColors.js's header comment for why this class
// of hardcoded EC roster data is safe to leave as-is: any non-matching
// email (every user at any other installation) correctly falls back to
// the real `user.full_name` wherever this map is consulted.
const USER_OWNER_MAP = {
  'yaron@ecconstructiongroup.com': 'Yaron Drilevich',
  'ethan@ecconstructiongroup.com': 'Ethan Magen',
  'micky@ecconstructiongroup.com': 'Micky Gad',
  'michelle@ecconstructiongroup.com': 'Michelle Ecenski',
  'matt@ecconstructiongroup.com': 'Matt',
  'karen@ecconstructiongroup.com': 'Karen',
};

// PRODUCTIZATION: color resolution moved to lib/ownerColors.js#getOwnerColor,
// which keeps EC's own hand-picked colors for these names (cosmetic nicety,
// no behavior change for EC) but — unlike this file's own previous inline
// OWNER_COLORS object — generates an equally distinct color for ANY other
// rep name instead of flattening every one of a new installation's real
// reps to the same gray "Unassigned". Every consumer
// (components/dailymap/AppointmentList.jsx, pages/MobileDayView.jsx) now
// imports getOwnerColor directly instead of this file's old OWNER_COLORS
// object, which has been removed.

function getTodayLocal() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function fmt12(t) {
  if (!t) return "—";
  const [h, m] = t.split(":").map(Number);
  const ampm = h >= 12 ? "PM" : "AM";
  return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${ampm}`;
}

export { fmt12 };

async function geocodeAddress(address) {
  const query = encodeURIComponent(address);
  const res = await fetch(`https://nominatim.openstreetmap.org/search?q=${query}&format=json&limit=1`, {
    headers: { "Accept-Language": "en" }
  });
  const data = await res.json();
  if (data?.length > 0) {
    return { lat: parseFloat(data[0].lat), lng: parseFloat(data[0].lon) };
  }
  return null;
}

export { geocodeAddress };

export default function DailyMap({ date: controlledDate, onDateChange, hideDatePicker, ownerFilter: controlledOwnerFilter } = {}) {
  const [selectedDate, setSelectedDate] = useState(controlledDate || getTodayLocal());

  // Controlled mode (e.g. My Day's Map view, which drives this from its own
  // Today/Tomorrow/Next 7 Days selector — PERMANENT RULE: that selector must
  // be authoritative for this date, never leaving a stale prior date active).
  // Standalone /daily-map usage (controlledDate undefined) keeps its own
  // internal state, unaffected.
  useEffect(() => {
    if (controlledDate && controlledDate !== selectedDate) {
      setSelectedDate(controlledDate);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [controlledDate]);

  const handleDateChange = (next) => {
    setSelectedDate(next);
    if (onDateChange) onDateChange(next);
  };
  const [appointments, setAppointments] = useState([]);
  const [loading, setLoading] = useState(true);
  const [routeError, setRouteError] = useState(null);
  const [view, setView] = useState("split");
  const [ownerFilter, setOwnerFilter] = useState(controlledOwnerFilter || "all");
  // My Day's own rep pills are authoritative when embedded there, so the
  // selected period's owner filter stays consistent between List and Map
  // (PERMANENT RULE) instead of Map silently reverting to "All Reps".
  useEffect(() => {
    if (controlledOwnerFilter && controlledOwnerFilter !== ownerFilter) {
      setOwnerFilter(controlledOwnerFilter);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [controlledOwnerFilter]);
  const [cityFilter, setCityFilter] = useState("all");
  const [projectTypeFilter, setProjectTypeFilter] = useState("all");
  const [selectedLead, setSelectedLead] = useState(null);
  const [contactOwners, setContactOwners] = useState([]);
  const [availableCities, setAvailableCities] = useState([]);
  const [availableProjectTypes, setAvailableProjectTypes] = useState([]);
  const [userRole, setUserRole] = useState(null);
  const [ownerConfig, setOwnerConfig] = useState({});
  const [routeDropdownOpen, setRouteDropdownOpen] = useState(false);
  const [routePanelOwner, setRoutePanelOwner] = useState(null);

  const { user } = useAuth();

  const loadSchedule = useCallback(async () => {
    setLoading(true);
    setRouteError(null);
    try {
      const data = await routingApi.getDailySchedule({
        owner: ownerFilter,
        date: selectedDate,
        city: cityFilter,
        projectType: projectTypeFilter,
      });

      const appts = (data.appointments || []).map(a => ({
        ...a,
        colorConfig: getOwnerColor(a.assigned_rep),
        fullAddress: a.verifiedAddress || a.normalizedAddress || `${a.property_address || ''}, ${a.city || ''}, CA`,
      }));

      setAppointments(appts);
      setOwnerConfig(data.owner_config || {});

      // Build unique owners/cities/project types from the full schedule
      const owners = [...new Set(appts.map(a => a.assigned_rep).filter(Boolean))].sort();
      setContactOwners(owners);
      setAvailableCities([...new Set(appts.map(a => a.city).filter(Boolean))].sort());
      setAvailableProjectTypes([...new Set(appts.map(a => a.project_type).filter(Boolean))].sort());
    } catch (e) {
      console.error('[DailyMap] Failed to load schedule:', e);
      setRouteError(e.message || 'Failed to load daily schedule. Please try refreshing.');
      // Do NOT clear appointments — preserve any previously loaded data
    } finally {
      setLoading(false);
    }
  }, [selectedDate, ownerFilter, cityFilter, projectTypeFilter]);

  useEffect(() => {
    if (user) {
      setUserRole(user.role);
      if (user.role === 'sales_rep') {
        const mappedOwner = USER_OWNER_MAP[user.email] || user.full_name;
        if (mappedOwner) setOwnerFilter(mappedOwner);
      }
    }
  }, [user]);

  useEffect(() => {
    loadSchedule();
  }, [loadSchedule]);

  const handleReassign = async (leadId, newOwner) => {
    // Refresh schedule after reassignment
    await loadSchedule();
  };

  const openRouteForSelectedOwner = () => {
    // Single owner selected — open the route panel for that owner
    if (ownerFilter !== 'all') {
      openOwnerRoute(ownerFilter);
    }
  };

  // "Open Route" — December 2026: Apple Maps' public web link has no
  // documented multi-stop/waypoint-chaining parameter the way Google's
  // `/maps/dir/A/B/C/...` does (confirmed platform limitation, not a
  // workaround-able bug), and the CRM must never open Google Maps for any
  // navigation/directions action. Per explicit product decision, this no
  // longer opens one combined multi-stop link at all — it opens a
  // same-page panel listing the owner's stops IN ORDER, each with its own
  // single-destination Apple Maps Directions button (the exact same
  // lib/myDayDirections.js helper every other Directions/Navigate action
  // in the CRM already uses). The rep taps through stop by stop instead
  // of one combined route — no functionality is silently dropped, every
  // stop (including the configured starting address, if any) is still
  // listed and still navigable.
  const openOwnerRoute = (ownerName) => {
    setRouteDropdownOpen(false);
    const ownerAppts = appointments.filter(a => a.coords && (a.assigned_rep || 'Unassigned') === ownerName);
    if (!ownerAppts.length) return;
    ownerAppts.sort((a, b) => (a.follow_up_time || '23:59').localeCompare(b.follow_up_time || '23:59'));
    setRoutePanelOwner(ownerName);
  };

  const routePanelStops = (() => {
    if (!routePanelOwner) return [];
    const startConfig = ownerConfig[routePanelOwner];
    const ownerAppts = appointments
      .filter(a => a.coords && (a.assigned_rep || 'Unassigned') === routePanelOwner)
      .sort((a, b) => (a.follow_up_time || '23:59').localeCompare(b.follow_up_time || '23:59'));
    const stops = [];
    if (startConfig?.address) {
      stops.push({ label: 'Starting location', address: startConfig.address, directionsUrl: getAppleMapsDirectionsUrl(startConfig.address) });
    }
    for (const a of ownerAppts) {
      stops.push({
        label: a.first_name || a.last_name ? `${a.first_name || ''} ${a.last_name || ''}`.trim() : 'Appointment',
        time: a.follow_up_time,
        address: a.fullAddress,
        directionsUrl: a.coords
          ? (getAppleMapsDirectionsUrlFromCoords(a.coords.lat, a.coords.lng) || getAppleMapsDirectionsUrl(a.fullAddress))
          : getAppleMapsDirectionsUrl(a.fullAddress),
      });
    }
    return stops;
  })();

  return (
    <div className="flex flex-col h-full">
      {/* Header */}
      <div className="flex items-center justify-between px-4 py-3 bg-white border-b border-slate-200 flex-shrink-0">
        <div className="flex items-center gap-3">
          <h1 className="text-lg font-bold text-slate-900">Daily Map</h1>
          {!hideDatePicker && (
            <input
              type="date"
              value={selectedDate}
              onChange={(e) => handleDateChange(e.target.value)}
              className="text-sm border border-slate-200 rounded-lg px-3 py-1.5"
            />
          )}
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={loadSchedule}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-600 bg-white border border-slate-200 rounded-lg hover:bg-slate-50"
          >
            <RefreshCw className="w-3.5 h-3.5" /> Refresh
          </button>
          {appointments.filter(a => a.coords).length > 0 && (
            ownerFilter !== "all" ? (
              <button
                onClick={openRouteForSelectedOwner}
                className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-700"
              >
                <Navigation className="w-3.5 h-3.5" /> Open Route
              </button>
            ) : (
              <div className="relative">
                <button
                  onClick={() => setRouteDropdownOpen(!routeDropdownOpen)}
                  className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-700"
                >
                  <Navigation className="w-3.5 h-3.5" /> Open Route
                  <ChevronDown className="w-3 h-3" />
                </button>
                {routeDropdownOpen && (
                  <>
                    <div className="fixed inset-0 z-40" onClick={() => setRouteDropdownOpen(false)} />
                    <div className="absolute right-0 top-full mt-1 bg-white border border-slate-200 rounded-lg shadow-lg z-50 min-w-[180px]">
                      {[...new Set(appointments.filter(a => a.coords).map(a => a.assigned_rep || "Unassigned"))].map(ownerName => (
                        <button
                          key={ownerName}
                          onClick={() => openOwnerRoute(ownerName)}
                          className="w-full text-left px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 transition-colors border-b border-slate-100 last:border-0"
                        >
                          {ownerName}
                        </button>
                      ))}
                    </div>
                  </>
                )}
              </div>
            )
          )}
          <div className="flex items-center gap-1 ml-2">
            <button
              onClick={() => setView("map")}
              aria-label="Map view"
              aria-pressed={view === "map"}
              className={`p-1.5 rounded-lg ${view === "map" ? "bg-slate-900 text-white" : "text-slate-400 hover:bg-slate-100"}`}
            >
              <MapIcon className="w-4 h-4" />
            </button>
            <button
              onClick={() => setView("list")}
              aria-label="List view"
              aria-pressed={view === "list"}
              className={`p-1.5 rounded-lg ${view === "list" ? "bg-slate-900 text-white" : "text-slate-400 hover:bg-slate-100"}`}
            >
              <List className="w-4 h-4" />
            </button>
            <button
              onClick={() => setView("split")}
              aria-label="Split view"
              aria-pressed={view === "split"}
              className={`p-1.5 rounded-lg ${view === "split" ? "bg-slate-900 text-white" : "text-slate-400 hover:bg-slate-100"}`}
            >
              <ChevronDown className="w-4 h-4" />
            </button>
          </div>
        </div>
      </div>

      {/* Filters */}
      <MapFilters
        ownerFilter={ownerFilter} setOwnerFilter={userRole === 'sales_rep' ? () => {} : setOwnerFilter}
        cityFilter={cityFilter} setCityFilter={setCityFilter}
        projectTypeFilter={projectTypeFilter} setProjectTypeFilter={setProjectTypeFilter}
        owners={contactOwners}
        cities={availableCities}
        projectTypes={availableProjectTypes}
      />

      {/* Error banner */}
      {routeError && (
        <div className="px-4 py-2 bg-red-50 border-b border-red-200 flex items-center gap-2 flex-shrink-0">
          <AlertTriangle className="w-4 h-4 text-red-500 flex-shrink-0" />
          <p className="text-xs text-red-700 font-semibold">{routeError}</p>
        </div>
      )}

      {/* Content — always rendered to preserve layout in all states */}
      <div className="flex-1 flex overflow-hidden min-h-0">
        {loading ? (
          <div className="flex-1 flex items-center justify-center">
            <div className="text-center">
              <RefreshCw className="w-6 h-6 text-slate-400 animate-spin mx-auto mb-2" />
              <p className="text-sm text-slate-500">Loading daily schedule...</p>
            </div>
          </div>
        ) : routeError && appointments.length === 0 ? (
          <div className="flex-1 flex items-center justify-center">
            <div className="text-center max-w-md px-4">
              <AlertTriangle className="w-10 h-10 text-red-400 mx-auto mb-3" />
              <p className="text-base font-semibold text-slate-700">Failed to load schedule</p>
              <p className="text-sm text-slate-500 mt-1">{routeError}</p>
              <button onClick={loadSchedule} className="mt-4 px-4 py-2 text-xs font-semibold text-white bg-amber-600 rounded-lg hover:bg-amber-700">Try Again</button>
            </div>
          </div>
        ) : appointments.length === 0 ? (
          <div className="flex-1 flex items-center justify-center">
            <div className="text-center">
              <MapPin className="w-12 h-12 text-slate-300 mx-auto mb-3" />
              <p className="text-base font-semibold text-slate-600">No appointments on this day</p>
              <p className="text-sm text-slate-400 mt-1">Select a different date or check filters</p>
            </div>
          </div>
        ) : (
          <>
        {(view === "map" || view === "split") && (
          <div className={view === "split" ? "w-1/2 h-full" : "w-full h-full"}>
            <MapView
              appointments={appointments}
              selectedLead={selectedLead}
              onSelectLead={setSelectedLead}
              onReassign={handleReassign}
              contactOwners={contactOwners}
              userRole={userRole}
            />
          </div>
        )}
        {(view === "list" || view === "split") && (
          <div className={view === "split" ? "w-1/2 h-full overflow-y-auto" : "w-full h-full overflow-y-auto"}>
            <AppointmentList
              appointments={appointments}
              selectedLead={selectedLead}
              onSelectLead={setSelectedLead}
              onReassign={handleReassign}
              contactOwners={contactOwners}
              userRole={userRole}
            />
          </div>
        )}
          </>
        )}
      </div>

      {/* "Open Route" panel — sequential per-stop Apple Maps, never one
          combined Google Maps multi-stop link. See openOwnerRoute's own
          comment above for why. */}
      {routePanelOwner && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" onClick={() => setRoutePanelOwner(null)}>
          <div
            className="bg-white rounded-xl shadow-xl max-w-md w-full max-h-[80vh] flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-4 py-3 border-b border-slate-200 flex-shrink-0">
              <div>
                <p className="text-sm font-bold text-slate-900">Today's Route — {routePanelOwner}</p>
                <p className="text-xs text-slate-500 mt-0.5">Tap Directions for each stop, in order, to navigate with Apple Maps.</p>
              </div>
              <button onClick={() => setRoutePanelOwner(null)} aria-label="Close" className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-100 flex-shrink-0">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="overflow-y-auto flex-1 p-2">
              {routePanelStops.map((stop, i) => (
                <div key={i} className="flex items-center gap-3 px-2 py-2.5 border-b border-slate-100 last:border-0">
                  <div className="w-6 h-6 rounded-full bg-slate-900 text-white text-xs font-bold flex items-center justify-center flex-shrink-0">
                    {i + 1}
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-semibold text-slate-800 truncate">{stop.label}{stop.time ? ` — ${stop.time}` : ''}</p>
                    <p className="text-xs text-slate-500 truncate">{stop.address}</p>
                  </div>
                  {stop.directionsUrl ? (
                    <a
                      href={stop.directionsUrl}
                      target="_blank" rel="noreferrer"
                      className="flex items-center gap-1 text-xs font-semibold text-blue-600 border border-blue-200 py-1.5 px-2.5 rounded-lg hover:bg-blue-50 transition-colors flex-shrink-0"
                    >
                      <Navigation className="w-3 h-3" /> Directions
                    </a>
                  ) : (
                    <span className="text-xs text-slate-300 flex-shrink-0">No address</span>
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
