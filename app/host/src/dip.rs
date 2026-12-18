// The full layout is used on Windows (Linux uses the point conversions;
// macOS works in points natively); all of it is tested everywhere.
#![cfg_attr(not(windows), allow(dead_code))]
//! Device-independent pixels (DIPs), the coordinates of the protocol, as
//! Electron's were. On macOS they are points (the OS's own units). On Windows
//! each display has its own scale, so the displays are laid out in DIPs the
//! way Chromium does: the primary at its own size from the origin, each other
//! display beside the one it touches, at its own size. A rectangle converts by
//! the display it is (mostly) on: its offset from that display's corner,
//! scaled. app/host/electron.js converts with the same rule from
//! screen.displays (`bounds`, `pixelBounds`, `scaleFactor`), so the shell and
//! the host always agree.

#[derive(Clone, Copy, Debug, PartialEq, Default)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Rect {
    pub const fn new(x: f64, y: f64, width: f64, height: f64) -> Self {
        Self { x, y, width, height }
    }
    pub fn right(&self) -> f64 {
        self.x + self.width
    }
    pub fn bottom(&self) -> f64 {
        self.y + self.height
    }
    pub fn round(&self) -> Rect {
        Rect::new(self.x.round(), self.y.round(), self.width.round(), self.height.round())
    }
    fn overlap(&self, o: &Rect) -> f64 {
        let w = (self.right().min(o.right()) - self.x.max(o.x)).max(0.0);
        let h = (self.bottom().min(o.bottom()) - self.y.max(o.y)).max(0.0);
        w * h
    }
    fn distance(&self, p: (f64, f64)) -> f64 {
        let dx = (self.x - p.0).max(0.0).max(p.0 - self.right());
        let dy = (self.y - p.1).max(0.0).max(p.1 - self.bottom());
        dx.hypot(dy)
    }
    fn center(&self) -> (f64, f64) {
        (self.x + self.width / 2.0, self.y + self.height / 2.0)
    }
}

/// A display as the OS reports it: physical pixels and a scale.
#[derive(Clone, Debug, PartialEq)]
pub struct Monitor {
    pub id: u32,
    pub pixel: Rect,
    pub pixel_work: Rect,
    pub scale: f64,
    pub primary: bool,
}

/// A display in both coordinate spaces.
#[derive(Clone, Debug, PartialEq)]
pub struct Display {
    pub id: u32,
    pub pixel: Rect,
    pub scale: f64,
    pub primary: bool,
    /// In DIPs.
    pub bounds: Rect,
    /// In DIPs.
    pub work: Rect,
}

const TOUCH: f64 = 1.0; // pixels: edges this close count as shared

/// Lays the monitors out in DIPs.
pub fn layout(mons: &[Monitor]) -> Vec<Display> {
    let scale_of = |m: &Monitor| if m.scale.is_finite() && m.scale > 0.0 { m.scale } else { 1.0 };
    let mut placed: Vec<Option<Rect>> = vec![None; mons.len()];
    let primary = mons.iter().position(|m| m.primary).unwrap_or(0);
    if let Some(p) = mons.get(primary) {
        let s = scale_of(p);
        // The primary keeps its pixel origin (0, 0 on Windows) divided by nothing:
        // Chromium puts it at the origin; a primary not at the origin is placed
        // by the same rule as the others, from the origin.
        placed[primary] = Some(Rect::new(p.pixel.x / s, p.pixel.y / s, p.pixel.width / s, p.pixel.height / s));
    }
    // Place the others next to a display already placed that they touch;
    // repeat until nothing more can be placed.
    loop {
        let mut progress = false;
        for (i, m) in mons.iter().enumerate() {
            if placed[i].is_some() {
                continue;
            }
            let s = scale_of(m);
            let (w, h) = (m.pixel.width / s, m.pixel.height / s);
            let found = mons.iter().enumerate().find_map(|(j, n)| {
                let d = placed[j]?;
                let ps = scale_of(n);
                let p = &n.pixel;
                let q = &m.pixel;
                let vertical_overlap = q.y < p.bottom() && q.bottom() > p.y;
                let horizontal_overlap = q.x < p.right() && q.right() > p.x;
                if (q.x - p.right()).abs() <= TOUCH && vertical_overlap {
                    Some(Rect::new(d.right(), d.y + (q.y - p.y) / ps, w, h)) // right of it
                } else if (q.right() - p.x).abs() <= TOUCH && vertical_overlap {
                    Some(Rect::new(d.x - w, d.y + (q.y - p.y) / ps, w, h)) // left of it
                } else if (q.y - p.bottom()).abs() <= TOUCH && horizontal_overlap {
                    Some(Rect::new(d.x + (q.x - p.x) / ps, d.bottom(), w, h)) // below it
                } else if (q.bottom() - p.y).abs() <= TOUCH && horizontal_overlap {
                    Some(Rect::new(d.x + (q.x - p.x) / ps, d.y - h, w, h)) // above it
                } else {
                    None
                }
            });
            if let Some(r) = found {
                placed[i] = Some(r);
                progress = true;
            }
        }
        if !progress {
            break;
        }
    }
    mons.iter()
        .zip(placed)
        .map(|(m, r)| {
            let s = scale_of(m);
            // Not touching anything (a gap between displays): its own pixels / scale.
            let bounds = r.unwrap_or(Rect::new(m.pixel.x / s, m.pixel.y / s, m.pixel.width / s, m.pixel.height / s));
            let work = Rect::new(
                bounds.x + (m.pixel_work.x - m.pixel.x) / s,
                bounds.y + (m.pixel_work.y - m.pixel.y) / s,
                m.pixel_work.width / s,
                m.pixel_work.height / s,
            );
            Display { id: m.id, pixel: m.pixel, scale: s, primary: m.primary, bounds: bounds.round(), work: work.round() }
        })
        .collect()
}

fn by_overlap<'a>(ds: &'a [Display], r: &Rect, area: impl Fn(&Display) -> Rect) -> Option<&'a Display> {
    let best = ds.iter().max_by(|a, b| r.overlap(&area(a)).total_cmp(&r.overlap(&area(b))))?;
    if r.overlap(&area(best)) > 0.0 {
        return Some(best);
    }
    let c = r.center();
    ds.iter().min_by(|a, b| area(a).distance(c).total_cmp(&area(b).distance(c)))
}

/// The display containing `p` (edges half-open: a shared edge belongs to the
/// display on its right or below), else the nearest one.
fn nearest(ds: &[Display], p: (f64, f64), area: impl Fn(&Display) -> Rect) -> Option<&Display> {
    let inside = |r: Rect| p.0 >= r.x && p.0 < r.right() && p.1 >= r.y && p.1 < r.bottom();
    if let Some(d) = ds.iter().find(|d| inside(area(d))) {
        return Some(d);
    }
    ds.iter().min_by(|a, b| area(a).distance(p).total_cmp(&area(b).distance(p)))
}

/// Physical pixels -> DIPs, by the display the rectangle is mostly on.
pub fn to_dip_rect(ds: &[Display], r: Rect) -> Rect {
    let Some(d) = by_overlap(ds, &r, |d| d.pixel) else { return r };
    Rect::new(d.bounds.x + (r.x - d.pixel.x) / d.scale, d.bounds.y + (r.y - d.pixel.y) / d.scale, r.width / d.scale, r.height / d.scale).round()
}

/// DIPs -> physical pixels, by the display the rectangle is mostly on.
pub fn to_physical_rect(ds: &[Display], r: Rect) -> Rect {
    let Some(d) = by_overlap(ds, &r, |d| d.bounds) else { return r };
    Rect::new(d.pixel.x + (r.x - d.bounds.x) * d.scale, d.pixel.y + (r.y - d.bounds.y) * d.scale, r.width * d.scale, r.height * d.scale).round()
}

pub fn to_dip_point(ds: &[Display], p: (f64, f64)) -> (f64, f64) {
    let Some(d) = nearest(ds, p, |d| d.pixel) else { return p };
    ((d.bounds.x + (p.0 - d.pixel.x) / d.scale).round(), (d.bounds.y + (p.1 - d.pixel.y) / d.scale).round())
}

#[allow(dead_code)] // the inverse of to_dip_point, kept with its test
pub fn to_physical_point(ds: &[Display], p: (f64, f64)) -> (f64, f64) {
    let Some(d) = nearest(ds, p, |d| d.bounds) else { return p };
    ((d.pixel.x + (p.0 - d.bounds.x) * d.scale).round(), (d.pixel.y + (p.1 - d.bounds.y) * d.scale).round())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mon(id: u32, x: f64, y: f64, w: f64, h: f64, scale: f64, primary: bool) -> Monitor {
        // A taskbar 48 px tall at the bottom.
        Monitor { id, pixel: Rect::new(x, y, w, h), pixel_work: Rect::new(x, y, w, h - 48.0), scale, primary }
    }

    #[test]
    fn one_display_at_100_percent_is_the_identity() {
        let ds = layout(&[mon(1, 0.0, 0.0, 1920.0, 1080.0, 1.0, true)]);
        assert_eq!(ds[0].bounds, Rect::new(0.0, 0.0, 1920.0, 1080.0));
        assert_eq!(ds[0].work, Rect::new(0.0, 0.0, 1920.0, 1032.0));
        let r = Rect::new(100.0, 200.0, 300.0, 400.0);
        assert_eq!(to_dip_rect(&ds, r), r);
        assert_eq!(to_physical_rect(&ds, r), r);
    }

    #[test]
    fn a_scaled_primary_divides_by_its_scale() {
        let ds = layout(&[mon(1, 0.0, 0.0, 3840.0, 2160.0, 2.0, true)]);
        assert_eq!(ds[0].bounds, Rect::new(0.0, 0.0, 1920.0, 1080.0));
        assert_eq!(ds[0].work, Rect::new(0.0, 0.0, 1920.0, 1056.0));
        assert_eq!(to_dip_rect(&ds, Rect::new(200.0, 100.0, 1520.0, 1280.0)), Rect::new(100.0, 50.0, 760.0, 640.0));
        assert_eq!(to_physical_rect(&ds, Rect::new(100.0, 50.0, 760.0, 640.0)), Rect::new(200.0, 100.0, 1520.0, 1280.0));
        assert_eq!(to_dip_point(&ds, (3000.0, 1000.0)), (1500.0, 500.0));
        assert_eq!(to_physical_point(&ds, (1500.0, 500.0)), (3000.0, 1000.0));
    }

    #[test]
    fn mixed_scales_sit_side_by_side_without_a_gap() {
        // A 4K primary at 200% with a 1080p display at 100% on its right, 300 px lower.
        let ds = layout(&[mon(1, 0.0, 0.0, 3840.0, 2160.0, 2.0, true), mon(2, 3840.0, 300.0, 1920.0, 1080.0, 1.0, false)]);
        assert_eq!(ds[0].bounds, Rect::new(0.0, 0.0, 1920.0, 1080.0));
        assert_eq!(ds[1].bounds, Rect::new(1920.0, 150.0, 1920.0, 1080.0), "right after the primary's 1920 DIPs");
        // A window on the second display.
        let phys = Rect::new(4000.0, 400.0, 800.0, 600.0);
        let dip = to_dip_rect(&ds, phys);
        assert_eq!(dip, Rect::new(2080.0, 250.0, 800.0, 600.0));
        assert_eq!(to_physical_rect(&ds, dip), phys, "round trip");
        // The pointer on each.
        assert_eq!(to_dip_point(&ds, (3839.0, 10.0)), (1920.0, 5.0));
        assert_eq!(to_dip_point(&ds, (3840.0, 400.0)), (1920.0, 250.0));
    }

    #[test]
    fn displays_left_above_and_below() {
        let ds = layout(&[
            mon(1, 0.0, 0.0, 2560.0, 1440.0, 1.25, true),
            mon(2, -1920.0, 0.0, 1920.0, 1080.0, 1.0, false),
            mon(3, 0.0, -1080.0, 1920.0, 1080.0, 1.5, false),
            mon(4, 0.0, 1440.0, 1920.0, 1080.0, 1.0, false),
        ]);
        assert_eq!(ds[0].bounds, Rect::new(0.0, 0.0, 2048.0, 1152.0));
        assert_eq!(ds[1].bounds, Rect::new(-1920.0, 0.0, 1920.0, 1080.0));
        assert_eq!(ds[2].bounds, Rect::new(0.0, -720.0, 1280.0, 720.0));
        assert_eq!(ds[3].bounds, Rect::new(0.0, 1152.0, 1920.0, 1080.0));
    }

    #[test]
    fn a_chain_is_placed_through_the_display_it_touches() {
        let ds = layout(&[
            mon(1, 0.0, 0.0, 1920.0, 1080.0, 1.0, true),
            mon(3, 3840.0, 0.0, 1920.0, 1080.0, 1.0, false), // touches only display 2
            mon(2, 1920.0, 0.0, 3840.0 - 1920.0, 1080.0, 2.0, false),
        ]);
        assert_eq!(ds[2].bounds, Rect::new(1920.0, 0.0, 960.0, 540.0));
        assert_eq!(ds[1].bounds, Rect::new(2880.0, 0.0, 1920.0, 1080.0));
    }

    #[test]
    fn a_rectangle_off_every_display_uses_the_nearest() {
        let ds = layout(&[mon(1, 0.0, 0.0, 3840.0, 2160.0, 2.0, true)]);
        assert_eq!(to_dip_rect(&ds, Rect::new(4000.0, 0.0, 200.0, 200.0)), Rect::new(2000.0, 0.0, 100.0, 100.0));
        assert_eq!(to_physical_rect(&ds, Rect::new(-100.0, -100.0, 10.0, 10.0)), Rect::new(-200.0, -200.0, 20.0, 20.0));
    }

    #[test]
    fn nonsense_scales_count_as_one_and_no_displays_is_the_identity() {
        let ds = layout(&[mon(1, 0.0, 0.0, 100.0, 100.0, 0.0, true), mon(2, 100.0, 0.0, 100.0, 100.0, f64::NAN, false)]);
        assert_eq!(ds[0].scale, 1.0);
        assert_eq!(ds[1].bounds, Rect::new(100.0, 0.0, 100.0, 100.0));
        let r = Rect::new(1.0, 2.0, 3.0, 4.0);
        assert_eq!(to_dip_rect(&[], r), r);
        assert_eq!(to_physical_point(&[], (1.0, 2.0)), (1.0, 2.0));
    }

    #[test]
    fn agrees_with_electron_js_rule() {
        // electron.js screenToDipRect: bounds.origin + (r - pixelBounds.origin) / scale.
        let ds = layout(&[mon(1, 0.0, 0.0, 2880.0, 1800.0, 1.5, true), mon(2, 2880.0, 0.0, 1920.0, 1080.0, 1.0, false)]);
        let d = &ds[1];
        let r = Rect::new(3000.0, 100.0, 500.0, 300.0);
        let expected = Rect::new(d.bounds.x + (r.x - d.pixel.x) / d.scale, d.bounds.y + (r.y - d.pixel.y) / d.scale, r.width / d.scale, r.height / d.scale).round();
        assert_eq!(to_dip_rect(&ds, r), expected);
    }
}
