// Build as an example in ratatui-3d 0.1.0 with its published Cargo.lock.
// The fixture has one identity node and unlit, solid sRGB colors per primitive.
use ratatui::{backend::CrosstermBackend, layout::Rect, Terminal, TerminalOptions, Viewport};
use ratatui_3d::prelude::*;
use std::{env, io, time::Instant};
mod bench_sink;
use bench_sink::Sink;

fn srgb(c: f32) -> u8 {
    let s = if c <= 0.0031308 {
        c * 12.92
    } else {
        1.055 * c.powf(1.0 / 2.4) - 0.055
    };
    (255.0 * s).round() as u8
}

fn main() -> io::Result<()> {
    let args: Vec<_> = env::args().collect();
    let path = &args[1];
    let area = Rect::new(0, 0, args[2].parse().unwrap(), args[3].parse().unwrap());
    let frames: usize = args[4].parse().unwrap();
    let meshes = ratatui_3d::loader::gltf::load_gltf(path).unwrap();
    let doc = gltf::Gltf::open(path).unwrap();
    let mut scene = Scene::new();
    let mut lo = Vec3::splat(f32::INFINITY);
    let mut hi = -lo;
    let mut triangles = 0;
    for (mesh, prim) in meshes
        .into_iter()
        .zip(doc.meshes().flat_map(|m| m.primitives()))
    {
        let [r, g, b, _] = prim.material().pbr_metallic_roughness().base_color_factor();
        let material =
            Material::default()
                .with_ambient(1.0)
                .with_color(Rgb(srgb(r), srgb(g), srgb(b)));
        for v in &mesh.vertices {
            lo = lo.min(v.position);
            hi = hi.max(v.position);
        }
        triangles += mesh.triangle_count();
        scene.add_object(SceneObject::new(mesh).with_material(material));
    }
    assert_eq!(triangles, 16384, "expected benchmark-knot.glb");
    scene.add_light(Light::ambient(Rgb(255, 255, 255), 1.0));
    let center = (lo + hi) * 0.5;
    let radius = (hi - lo).length() * 0.5;
    let mut state = Viewport3DState::new(
        Camera {
            target: center,
            projection: Projection::Perspective {
                fov_y: std::f32::consts::FRAC_PI_3,
                near: 0.01 * radius,
                far: 20.0 * radius,
            },
            ..Default::default()
        },
        RenderMode::HalfBlock,
    );
    let mut sink = Sink::default();
    let mut term = Terminal::with_options(
        CrosstermBackend::new(&mut sink),
        TerminalOptions {
            viewport: Viewport::Fixed(area),
        },
    )?;
    let start = Instant::now();
    for frame in 1..=frames {
        let (sin, cos) = (frame as f32 * (0.8 / 60.0)).sin_cos();
        state.camera.position = center + 2.0 * radius * Vec3::new(sin, 0.0, cos);
        term.draw(|f| f.render_stateful_widget(Viewport3D::new(&scene), area, &mut state))?;
    }
    let ms = start.elapsed().as_secs_f64() * 1000.0;
    drop(term);
    let first = std::str::from_utf8(&sink.first).unwrap();
    let cells = first.matches('▀').count();
    let colors = scene
        .objects
        .iter()
        .filter(|obj| {
            let Rgb(r, g, b) = obj.material.color;
            first.contains(&format!(";2;{r};{g};{b}"))
        })
        .count();
    assert!(
        colors >= 4,
        "expected multiple knot colors in the ANSI frame"
    );
    assert_eq!(cells, usize::from(area.width) * usize::from(area.height));
    assert!(first.contains("38;2;") && first.contains("48;2;") && sink.bytes > first.len());
    println!(
        r#"{{"mode":"blocks","frames":{frames},"cells":{cells},"triangles":{triangles},"colors":{colors},"bytes":{},"ms":{ms}}}"#,
        sink.bytes
    );
    Ok(())
}
